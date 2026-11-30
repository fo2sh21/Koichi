// @ts-expect-error: erasableSyntaxOnly forbids namespaces; the fixture needs a real namespace for LSP gold
export namespace Shapes {
  export interface Box {
    w: number;
    h: number;
  }

  export function area(b: Box): number {
    return b.w * b.h;
  }

  export class Square implements Box {
    w = 0;
    h = 0;

    constructor(side: number) {
      this.w = side;
      this.h = side;
    }
  }
}
