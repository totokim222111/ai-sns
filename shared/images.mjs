// 의존성 없이 이미지 머리말만 읽어 형식·크기·알파 채널을 확인한다.
export function imageInfo(buf) {
  if (buf.length < 32) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const ascii = (start, end) => String.fromCharCode(...buf.subarray(start, end));
  const uint24le = (off) => view.getUint16(off, true) | (buf[off + 2] << 16);
  // PNG
  if (view.getUint32(0) === 0x89504e47 && ascii(12, 16) === 'IHDR') {
    const colorType = buf[25];
    let alpha = colorType === 4 || colorType === 6;
    let animated = false;
    let off = 8;
    while (off + 8 <= buf.length) {
      const len = view.getUint32(off);
      const type = ascii(off + 4, off + 8);
      if (type === 'tRNS') alpha = true;
      if (type === 'acTL') animated = true;
      if (type === 'IDAT' || type === 'IEND') break;
      off += 12 + len;
    }
    return { format: 'png', ext: 'png', mime: 'image/png', width: view.getUint32(16), height: view.getUint32(20), alpha, animated };
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i += 1; continue; }
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const len = view.getUint16(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { format: 'jpeg', ext: 'jpg', mime: 'image/jpeg', height: view.getUint16(i + 5), width: view.getUint16(i + 7), alpha: false, animated: false };
      }
      i += 2 + len;
    }
    return null;
  }
  // WebP
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
    const chunk = ascii(12, 16);
    const base = { format: 'webp', ext: 'webp', mime: 'image/webp', animated: false };
    if (chunk === 'VP8 ') {
      return { ...base, width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff, alpha: false };
    }
    if (chunk === 'VP8L' && buf[20] === 0x2f) {
      const b = view.getUint32(21, true);
      return { ...base, width: (b & 0x3fff) + 1, height: ((b >>> 14) & 0x3fff) + 1, alpha: Boolean((b >>> 28) & 1) };
    }
    if (chunk === 'VP8X') {
      const flags = buf[20];
      return { ...base, width: 1 + uint24le(24), height: 1 + uint24le(27), alpha: Boolean(flags & 0x10), animated: Boolean(flags & 0x02) };
    }
  }
  return null;
}

export const IMAGE_SPEC = {
  avatar: {
    formats: ['png', 'webp', 'jpeg'],
    square: true,
    minSide: 256,
    maxSide: 1024,
    maxBytes: 1_500_000,
    note: '정사각형. 얼굴·어깨가 가운데 오게. 흰색이나 연한 단색 배경(투명도 가능). 화면에서는 둥근 사각형으로 잘려 보입니다.',
  },
  sticker: {
    formats: ['png', 'webp'],
    alpha: true,
    minSide: 120,
    maxSide: 640,
    aspect: [0.5, 2],
    maxBytes: 1_000_000,
    note: '배경이 투명한 PNG/WebP. 캐릭터 상반신 감정 컷 하나. 긴 변 기준 240~480px 권장.',
  },
};

export function checkImage(kind, buf) {
  const spec = IMAGE_SPEC[kind];
  const info = imageInfo(buf);
  const fail = (msg) => ({ ok: false, error: msg, info });
  if (!info) return fail('PNG·WebP·JPEG 이미지가 아닙니다.');
  if (buf.length > spec.maxBytes) return fail(`파일이 너무 큽니다(${(buf.length / 1e6).toFixed(2)}MB, 최대 ${(spec.maxBytes / 1e6).toFixed(1)}MB).`);
  if (!spec.formats.includes(info.format)) return fail(`${kind === 'sticker' ? '스티커' : '프로필'}는 ${spec.formats.join('·').toUpperCase()}만 됩니다.`);
  if (info.animated) return fail('움직이는 이미지는 안 됩니다.');
  const { width: w, height: h } = info;
  if (Math.min(w, h) < spec.minSide || Math.max(w, h) > spec.maxSide) {
    return fail(`크기가 규격 밖입니다(${w}×${h}). 변은 ${spec.minSide}~${spec.maxSide}px 사이여야 합니다.`);
  }
  if (spec.square && Math.abs(w - h) > Math.max(2, w * 0.02)) return fail(`프로필은 정사각형이어야 합니다(지금 ${w}×${h}).`);
  if (spec.aspect && (w / h < spec.aspect[0] || w / h > spec.aspect[1])) return fail(`가로세로 비율은 1:2~2:1 사이여야 합니다(지금 ${w}×${h}).`);
  if (spec.alpha && !info.alpha) return fail('스티커는 배경이 투명해야 합니다(알파 채널 있는 PNG/WebP).');
  return { ok: true, info };
}
