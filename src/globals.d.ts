// Wrangler bundles *.txt imports as plain strings; tell TypeScript about it.
declare module "*.txt" {
  const content: string;
  export default content;
}
