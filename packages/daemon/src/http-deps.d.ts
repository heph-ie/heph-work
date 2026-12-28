declare module "mime-types" {
  export function lookup(path: string): string | false
  export function contentType(path: string): string | false
}

declare module "range-parser" {
  export default function parseRange(
    size: number,
    header: string,
  ): -1 | -2 | { start: number; end: number }[]
}
