import { tokenize, type Token } from './tokenize.js'

/** Paints one file at a time. */
export class CodeView {
  constructor(private readonly paint: (tokens: readonly Token[]) => void) {}

  show(text: string): void {
    this.paint(tokenize(text))
  }
}
