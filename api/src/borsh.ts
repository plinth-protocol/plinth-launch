// Minimal borsh writer/reader (no external dependencies)
import { PublicKey } from "@solana/web3.js";

export class W {
  parts: Buffer[] = [];
  u8(v: number) { const b = Buffer.alloc(1); b.writeUInt8(v); this.parts.push(b); return this; }
  u16(v: number) { const b = Buffer.alloc(2); b.writeUInt16LE(v); this.parts.push(b); return this; }
  u32(v: number) { const b = Buffer.alloc(4); b.writeUInt32LE(v); this.parts.push(b); return this; }
  u64(v: bigint | number | string) {
    const x = BigInt(v);
    if (x < 0n || x > 0xffffffffffffffffn) throw new Error("u64 out of range: " + x);
    const b = Buffer.alloc(8); b.writeBigUInt64LE(x); this.parts.push(b); return this;
  }
  str(s: string) { const d = Buffer.from(s, "utf8"); this.u32(d.length); this.parts.push(d); return this; }
  pk(p: PublicKey) { this.parts.push(p.toBuffer()); return this; }
  raw(b: Buffer | Uint8Array) { this.parts.push(Buffer.from(b)); return this; }
  done(): Buffer { return Buffer.concat(this.parts); }
}

export class R {
  o = 0;
  b: Buffer;
  constructor(b: Buffer) { this.b = b; }
  u8() { const v = this.b.readUInt8(this.o); this.o += 1; return v; }
  u16() { const v = this.b.readUInt16LE(this.o); this.o += 2; return v; }
  u32() { const v = this.b.readUInt32LE(this.o); this.o += 4; return v; }
  u64() { const v = this.b.readBigUInt64LE(this.o); this.o += 8; return v; }
  str() { const n = this.u32(); const s = this.b.subarray(this.o, this.o + n).toString("utf8"); this.o += n; return s; }
  pk() { const p = new PublicKey(this.b.subarray(this.o, this.o + 32)); this.o += 32; return p; }
  skip(n: number) { this.o += n; return this; }
  rest() { return this.b.subarray(this.o); }
}

export const u64At = (b: Buffer, o: number) => b.readBigUInt64LE(o);
export const pkAt = (b: Buffer, o: number) => new PublicKey(b.subarray(o, o + 32));
export const cstr = (b: Buffer) => { const i = b.indexOf(0); return (i < 0 ? b : b.subarray(0, i)).toString("utf8"); };
