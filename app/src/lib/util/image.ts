export function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
	return new Promise((resolve, reject) => {
		canvas.toBlob((blob) => {
			if (blob) resolve(blob);
			else reject(new Error("Canvas encoding failed"));
		}, "image/png");
	});
}

function rotationMatrix(axis: [number, number, number], angle: number): number[][] {
	const rad = angle * (Math.PI / 180);
	const c = Math.cos(rad);
	const s = Math.sin(rad);
	const t = 1 - c;
	const [x, y, z] = axis;

	return [
		[t * x * x + c, t * x * y - s * z, t * x * z + s * y],
		[t * x * y + s * z, t * y * y + c, t * y * z - s * x],
		[t * x * z - s * y, t * y * z + s * x, t * z * z + c],
	];
}

function applyRotation(m: number[][], v: [number, number, number]): [number, number, number] {
	return [
		m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
		m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
		m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
	];
}

function multiplyMatrices(a: number[][], b: number[][]): number[][] {
	const result = Array.from({ length: 3 }, () => Array(3).fill(0));
	for (let i = 0; i < 3; i++) {
		for (let j = 0; j < 3; j++) {
			for (let k = 0; k < 3; k++) {
				result[i][j] += a[i][k] * b[k][j];
			}
		}
	}
	return result;
}

function pixelsOf(bitmap: ImageBitmap): ImageData {
	const canvas = document.createElement("canvas");
	canvas.width = bitmap.width;
	canvas.height = bitmap.height;
	const ctx = canvas.getContext("2d")!;
	ctx.drawImage(bitmap, 0, 0);
	return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

/** An equirectangular panorama reprojected to a perspective view looking `theta` degrees
 *  right of its center and `phi` degrees down. */
export function perspectiveView(
	bitmap: ImageBitmap,
	fov: number,
	theta: number,
	phi: number,
	outputWidth: number,
	outputHeight: number,
): HTMLCanvasElement {
	const out = document.createElement("canvas");
	out.width = outputWidth;
	out.height = outputHeight;
	const perspectiveCtx = out.getContext("2d")!;

	const f = (0.5 * outputWidth) / Math.tan((fov / 2) * (Math.PI / 180));
	const cx = outputWidth / 2;
	const cy = outputHeight / 2;

	const { width: inputWidth, height: inputHeight, data: inputData } = pixelsOf(bitmap);

	const outputImageData = perspectiveCtx.createImageData(outputWidth, outputHeight);
	const outputData = outputImageData.data;

	const r1 = rotationMatrix([0, 1, 0], theta);
	const rotatedXAxis = applyRotation(r1, [1, 0, 0]);
	const r2 = rotationMatrix(rotatedXAxis, phi);
	const r = multiplyMatrices(r2, r1);

	for (let y = 0; y < outputHeight; y++) {
		for (let x = 0; x < outputWidth; x++) {
			const nx = (x - cx) / f;
			const ny = (y - cy) / f;
			const nz = 1;

			const [rx, ry, rz] = applyRotation(r, [nx, ny, nz]);
			const lon = Math.atan2(rx, rz);
			const lat = Math.asin(ry / Math.sqrt(rx * rx + ry * ry + rz * rz));

			const u = Math.floor((lon / (2 * Math.PI) + 0.5) * inputWidth);
			const v = Math.floor((lat / Math.PI + 0.5) * inputHeight);

			if (u >= 0 && u < inputWidth && v >= 0 && v < inputHeight) {
				const srcOffset = (v * inputWidth + u) * 4;
				const destOffset = (y * outputWidth + x) * 4;
				outputData[destOffset] = inputData[srcOffset];
				outputData[destOffset + 1] = inputData[srcOffset + 1];
				outputData[destOffset + 2] = inputData[srcOffset + 2];
				outputData[destOffset + 3] = 255;
			}
		}
	}

	perspectiveCtx.putImageData(outputImageData, 0, 0);
	return out;
}

/** Cover-crop a canvas to the exact output dimensions using high-quality scaling. */
export function drawScaled(
	source: HTMLCanvasElement,
	width: number,
	height: number,
): HTMLCanvasElement | null {
	const scale = Math.max(width / source.width, height / source.height);
	const sw = width / scale;
	const sh = height / scale;
	const out = document.createElement("canvas");
	out.width = width;
	out.height = height;
	const ctx = out.getContext("2d");
	if (!ctx) return null;
	ctx.imageSmoothingEnabled = true;
	ctx.imageSmoothingQuality = "high";
	ctx.drawImage(
		source,
		(source.width - sw) / 2,
		(source.height - sh) / 2,
		sw,
		sh,
		0,
		0,
		width,
		height,
	);
	return out;
}

/** Hash of a downsampled frame, or null while it is still blank or a solid fill. */
export function frameFingerprint(pixels: Uint8ClampedArray): number | null {
	let hash = 2166136261;
	let min = 255;
	let max = 0;
	let visible = 0;
	for (let i = 0; i < pixels.length; i += 4) {
		const r = pixels[i];
		const g = pixels[i + 1];
		const b = pixels[i + 2];
		if (pixels[i + 3] > 0) visible++;
		min = Math.min(min, r, g, b);
		max = Math.max(max, r, g, b);
		hash = Math.imul(hash ^ r, 16777619);
		hash = Math.imul(hash ^ g, 16777619);
		hash = Math.imul(hash ^ b, 16777619);
	}
	return visible > pixels.length / 8 && max - min > 4 ? hash >>> 0 : null;
}
