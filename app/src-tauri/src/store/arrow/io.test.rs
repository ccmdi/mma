use super::*;
use crate::test_util::{ipc_compression, loc, TempDir};

const LAYOUTS: [Ipc; 2] = [Ipc::Mapped, Ipc::Compressed];

fn rows() -> Vec<Location> {
    (1..=2000).map(|id| loc(id, f64::from(id), 1.0)).collect()
}

#[test]
fn either_layout_reads_back_the_rows_it_was_written_with() {
    let dir = TempDir::new("mma_test_ipc_layouts");
    let batch = locations_to_batch(&rows());
    for (i, layout) in LAYOUTS.into_iter().enumerate() {
        let path = dir.join(format!("{i}.arrow"));
        layout.write(&path, &batch).unwrap();

        assert_eq!(batch_to_locations(&read_arrow_ipc(&path).unwrap()), rows());
        assert_eq!(
            batch_to_locations(&read_arrow_ipc_mmap(&path).unwrap().0),
            rows()
        );
        assert_eq!(
            batch_to_locations(&read_arrow_ipc_bytes(&layout.bytes(&batch).unwrap()).unwrap()),
            rows()
        );
    }
}

#[test]
fn only_a_batch_big_enough_to_pay_for_it_is_compressed() {
    let big = locations_to_batch(&rows());
    let small = locations_to_batch(&rows()[..1]);
    assert!(big.get_array_memory_size() >= COMPRESSED_FROM);
    assert_eq!(ipc_compression(&Ipc::Mapped.bytes(&big).unwrap()), None);
    assert_eq!(
        ipc_compression(&Ipc::Compressed.bytes(&big).unwrap()),
        Some(CompressionType::ZSTD)
    );
    assert_eq!(
        ipc_compression(&Ipc::Compressed.bytes(&small).unwrap()),
        None
    );
}
