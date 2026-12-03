// 機材画像の検証と読み書きの共通処理（D1 の BLOB に保存する）。

export const IMAGE_MAX_BYTES = 1024 * 1024;

// Content-Type（パラメータを除いた小文字）→ 保存する image_type。
const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

// Content-Type ヘッダーから媒体型だけを取り出す。対応していなければ null。
export function parseImageContentType(header: string | undefined): string | null {
  const mime = (header ?? "").split(";")[0].trim().toLowerCase();
  return ALLOWED_TYPES.has(mime) ? mime : null;
}

// 先頭のバイト列（マジックナンバー）から実際の形式を判定する。判定できなければ null。
// 宣言された Content-Type と一致するかを見るために使う。
export function sniffImageType(bytes: Uint8Array): string | null {
  const startsWith = (sig: number[], offset = 0) =>
    sig.every((b, i) => bytes[offset + i] === b);
  if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  // WebP は "RIFF" + サイズ（4 バイト）+ "WEBP"。
  if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)) {
    return "image/webp";
  }
  return null;
}

export const TOO_LARGE = Symbol("too-large");

// リクエストボディを上限付きで読む。上限を超えたら途中で読み止めて TOO_LARGE を返す
// （Content-Length が無い・偽りでもメモリを使い切らない）。
export async function readBodyLimited(
  request: Request,
  maxBytes: number,
): Promise<ArrayBuffer | typeof TOO_LARGE> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) return TOO_LARGE;
  if (!request.body) return new ArrayBuffer(0);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return TOO_LARGE;
    }
    chunks.push(value);
  }

  const buffer = new ArrayBuffer(total);
  const out = new Uint8Array(buffer);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return buffer;
}

// D1 から読んだ BLOB を ArrayBuffer として取り出す。想定外の型なら null。
// 実行環境によっては BLOB が数値の配列で返ることがあるため、それも受け付ける。
export function blobToArrayBuffer(value: unknown): ArrayBuffer | null {
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
  }
  if (Array.isArray(value)) {
    return Uint8Array.from(value as number[]).buffer as ArrayBuffer;
  }
  return null;
}
