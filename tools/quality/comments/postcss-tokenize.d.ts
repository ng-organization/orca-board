declare module "postcss/lib/tokenize" {
  type PostcssToken = readonly [
    kind: string,
    content: string,
    startOffset?: number,
    endOffset?: number,
  ];
  interface PostcssTokenizer {
    nextToken: () => PostcssToken | undefined;
  }
  export default function tokenize(
    input: { readonly css: string },
    options?: { readonly ignoreErrors?: boolean },
  ): PostcssTokenizer;
}
