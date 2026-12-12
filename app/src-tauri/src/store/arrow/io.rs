//! Arrow IPC files: buffered atomic writes, mmap reads, orphaned temp sweep.

use super::*;
use crate::store::arrow::migrate;
use crate::store::storage::atomic_write;
use crate::types::{AppError, AppResult};
use arrow_ipc::reader::FileReader;
use arrow_ipc::writer::{FileWriter, IpcWriteOptions};
use arrow_ipc::CompressionType;
use arrow_select::concat;
use std::fs::File;
use std::io::{BufWriter, Cursor, Read, Seek, Write};
use std::panic;
use std::panic::AssertUnwindSafe;
use std::path::Path;
use std::sync::Arc;

/// How an Arrow IPC file holds its buffers.
#[derive(Clone, Copy)]
pub(crate) enum Ipc {
    /// As they lie in memory, so a memory map reads the file in place: a map's base.
    Mapped,
    /// ZSTD-compressed once the batch reaches [`COMPRESSED_FROM`] bytes, for what is read
    /// whole: commits, the uncommitted delta, undo steps.
    Compressed,
}

/// Arrow sets up a ZSTD encoder for every buffer, about 5 ms a file, which a smaller batch
/// does not earn back in space.
const COMPRESSED_FROM: usize = 64 * 1024;

impl Ipc {
    /// Atomically write a RecordBatch to an Arrow IPC file.
    ///
    /// Uses a 1 MB `BufWriter` (unbuffered writes are ~15x slower on Windows).
    /// The write targets a `.tmp` sibling then renames, so readers never see
    /// a partial file.
    pub(crate) fn write(self, path: &Path, batch: &RecordBatch) -> AppResult<()> {
        atomic_write(path, |file| {
            self.encode(BufWriter::with_capacity(1 << 20, file), batch)
        })
    }

    /// A RecordBatch as the bytes of an Arrow IPC file.
    pub(crate) fn bytes(self, batch: &RecordBatch) -> AppResult<Vec<u8>> {
        let mut bytes = Vec::new();
        self.encode(&mut bytes, batch)?;
        Ok(bytes)
    }

    fn encode(self, out: impl Write, batch: &RecordBatch) -> AppResult<()> {
        let compression = match self {
            Ipc::Mapped => None,
            Ipc::Compressed => {
                (batch.get_array_memory_size() >= COMPRESSED_FROM).then_some(CompressionType::ZSTD)
            }
        };
        let options = IpcWriteOptions::default().try_with_compression(compression)?;
        let mut writer = FileWriter::try_new_with_options(out, &batch.schema(), options)?;
        writer.write(batch)?;
        writer.finish()?;
        Ok(())
    }
}

/// Read an Arrow IPC file into a single RecordBatch.
///
/// If the file contains multiple batches they are concatenated. An empty or
/// missing-batch file returns an empty batch with the location schema.
pub(crate) fn read_arrow_ipc(path: &Path) -> AppResult<RecordBatch> {
    read_ipc(File::open(path)?)
}

/// [`read_arrow_ipc`] over the bytes of an Arrow IPC file.
pub(crate) fn read_arrow_ipc_bytes(bytes: &[u8]) -> AppResult<RecordBatch> {
    read_ipc(Cursor::new(bytes))
}

fn read_ipc(source: impl Read + Seek) -> AppResult<RecordBatch> {
    let reader = FileReader::try_new(source, None)?;
    let mut batches = Vec::new();
    for batch in reader {
        batches.push(migrate::migrate(batch?)?);
    }
    match batches.len() {
        0 => Ok(RecordBatch::new_empty(Arc::new(location_schema()))),
        1 => Ok(batches.pop().unwrap()),
        _ => concat::concat_batches(&batches[0].schema(), &batches).map_err(AppError::from),
    }
}

/// Keeps the mmap alive for as long as the RecordBatch references it.
pub(crate) struct MmapHandle {
    _buffer: arrow_buffer::Buffer,
}

/// Zero-copy Arrow IPC read via memory-mapped file.
///
/// Returns the batch alongside an [`MmapHandle`] that must be kept alive for
/// as long as any array data from the batch is referenced. Parses the IPC
/// footer and record-batch blocks directly from the mmap buffer, avoiding
/// any heap allocation for the raw column data.
pub(crate) fn read_arrow_ipc_mmap(path: &Path) -> AppResult<(RecordBatch, MmapHandle)> {
    use arrow_buffer::Buffer;
    use arrow_ipc::reader::{read_footer_length, FileDecoder};
    use arrow_ipc::{convert::fb_to_schema, root_as_footer};
    use std::sync::Arc;

    let file = File::open(path)?;
    // SAFETY: we own the file exclusively; no other process modifies it while mapped.
    // On Windows, the mmap holds an exclusive lock preventing external modification.
    let mmap = unsafe { memmap2::Mmap::map(&file) }?;
    let buffer = Buffer::from(bytes::Bytes::from_owner(mmap));

    let buf_len = buffer.len();
    if buf_len < 10 {
        return Err(AppError(format!(
            "Arrow file {} is truncated ({buf_len} bytes)",
            path.display()
        )));
    }

    let trailer: [u8; 10] = buffer[buf_len - 10..].try_into().unwrap();
    let footer_len = read_footer_length(trailer)?;
    let footer = root_as_footer(&buffer[buf_len - 10 - footer_len..buf_len - 10])
        .map_err(|e| AppError(e.to_string()))?;
    let fb_schema = footer.schema().ok_or_else(|| {
        AppError(format!(
            "Arrow file {}: footer has no schema",
            path.display()
        ))
    })?;
    // fb_to_schema panics (not Errs) on out-of-range enum values in a corrupted footer.
    let schema = panic::catch_unwind(AssertUnwindSafe(|| fb_to_schema(fb_schema)))
        .map_err(|_| AppError(format!("Arrow file {}: corrupted footer", path.display())))?;
    let schema = Arc::new(schema);
    let mut decoder = FileDecoder::new(schema.clone(), footer.version());

    // Read dictionaries if present
    for block in footer.dictionaries().iter().flatten() {
        let block_len = block.bodyLength() as usize + block.metaDataLength() as usize;
        let data = buffer.slice_with_length(block.offset() as usize, block_len);
        decoder.read_dictionary(block, &data)?;
    }

    let blocks = footer.recordBatches();
    let blocks = blocks.as_ref();
    #[allow(clippy::redundant_closure_for_method_calls)]
    let empty = blocks.is_none_or(|b| b.is_empty());
    if empty {
        return Ok((
            RecordBatch::new_empty(schema),
            MmapHandle { _buffer: buffer },
        ));
    }
    let blocks = blocks.unwrap();

    if blocks.len() == 1 {
        let block = blocks.get(0);
        let block_len = block.bodyLength() as usize + block.metaDataLength() as usize;
        let data = buffer.slice_with_length(block.offset() as usize, block_len);
        let batch = decoder
            .read_record_batch(block, &data)?
            .unwrap_or_else(|| RecordBatch::new_empty(schema));
        Ok((migrate::migrate(batch)?, MmapHandle { _buffer: buffer }))
    } else {
        let mut batches = Vec::with_capacity(blocks.len());
        for i in 0..blocks.len() {
            let block = blocks.get(i);
            let block_len = block.bodyLength() as usize + block.metaDataLength() as usize;
            let data = buffer.slice_with_length(block.offset() as usize, block_len);
            if let Some(batch) = decoder.read_record_batch(block, &data)? {
                batches.push(batch);
            }
        }
        let merged = concat::concat_batches(&schema, &batches)?;
        Ok((migrate::migrate(merged)?, MmapHandle { _buffer: buffer }))
    }
}

#[cfg(test)]
#[path = "io.test.rs"]
mod tests;
