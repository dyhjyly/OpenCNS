/**
 * 流式过滤器：把没闭合的 [ 标记先扣住，别让屏幕出现半个标记。
 *
 * 只针对方括号（[下次醒来 …]、[关掉闹钟] 这些）；闭合了就放出来，
 * 一直没闭合就等 flush 时一起放出去，再交给后面的清理删掉。
 */
export class StreamHoldFilter {
  private buf = '';

  push(chunk: string): string {
    this.buf += chunk;
    const open = this.buf.lastIndexOf('[');
    const close = this.buf.lastIndexOf(']');
    if (open > close) {
      const head = this.buf.slice(0, open);
      this.buf = this.buf.slice(open);
      return head;
    }
    const out = this.buf;
    this.buf = '';
    return out;
  }

  flush(): string {
    const out = this.buf;
    this.buf = '';
    return out;
  }
}
