// .glsl files are bundled as raw text (esbuild text loader) so the shader
// source is inlined into the single-file extension bundle.
declare module "*.glsl" {
  const source: string;
  export default source;
}
