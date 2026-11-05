import type { ShaderModule } from "@luma.gl/shadertools";

const glslUniformBlock = `\
layout(std140) uniform sdfMarkerUniforms {
  float radiusPixels;
  highp int shapeType;
  float lineWidthPixels;
  vec4 lineColor;
} sdfMarker;
`;

export type SDFMarkerProps = {
	radiusPixels: number;
	shapeType: number;
	lineWidthPixels: number;
	lineColor: [number, number, number, number];
};

export const sdfMarkerUniforms = {
	name: "sdfMarker",
	vs: glslUniformBlock,
	fs: glslUniformBlock,
	source: "",
	uniformTypes: {
		radiusPixels: "f32",
		shapeType: "i32",
		lineWidthPixels: "f32",
		lineColor: "vec4<f32>",
	},
} as const satisfies ShaderModule<SDFMarkerProps>;
