// The build stamp the main process and the preload share (`buildStamp` in vite.node.config.ts).
declare module "virtual:build-stamp" {
  const stamp: string;
  export default stamp;
}
