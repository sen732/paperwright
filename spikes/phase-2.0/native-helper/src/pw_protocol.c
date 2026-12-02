/* Length-prefixed request parser. Pure C, no OS calls, so it is unit-tested on Linux and Windows.
 * Layout (all integers little-endian):
 *   "PWRQ" | u16 version=1 | u16 op=1 (REPLACE) | 3 x ( u32 byteLength | UTF-8 bytes )   fields: target, replacement, backup
 * backup length 0 means "no backup". Anything after the last field is an error. */
#include "pw_protocol.h"

static uint32_t rd32(const uint8_t *p) { return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24); }
static uint16_t rd16(const uint8_t *p) { return (uint16_t)(p[0] | (p[1] << 8)); }

/* Strict UTF-8 -> UTF-16. Rejects overlong forms, surrogate code points, > U+10FFFF, NUL, C0/C1 controls, DEL, U+FFFE/U+FFFF.
 * Returns 0 ok, -1 invalid, -2 too long for `cap` units. */
static int utf8_to_utf16(const uint8_t *s, size_t n, pw_u16 *out, size_t cap, size_t *outn) {
  size_t i = 0, o = 0;
  while (i < n) {
    uint32_t cp;
    uint8_t b = s[i];
    if (b < 0x80) { cp = b; i += 1; }
    else if (b >= 0xC2 && b <= 0xDF) {
      if (i + 1 >= n || (s[i + 1] & 0xC0) != 0x80) return -1;
      cp = ((uint32_t)(b & 0x1F) << 6) | (s[i + 1] & 0x3F); i += 2;
    } else if (b >= 0xE0 && b <= 0xEF) {
      if (i + 2 >= n || (s[i + 1] & 0xC0) != 0x80 || (s[i + 2] & 0xC0) != 0x80) return -1;
      cp = ((uint32_t)(b & 0x0F) << 12) | ((uint32_t)(s[i + 1] & 0x3F) << 6) | (s[i + 2] & 0x3F); i += 3;
      if (cp < 0x800 || (cp >= 0xD800 && cp <= 0xDFFF)) return -1;
    } else if (b >= 0xF0 && b <= 0xF4) {
      if (i + 3 >= n || (s[i + 1] & 0xC0) != 0x80 || (s[i + 2] & 0xC0) != 0x80 || (s[i + 3] & 0xC0) != 0x80) return -1;
      cp = ((uint32_t)(b & 0x07) << 18) | ((uint32_t)(s[i + 1] & 0x3F) << 12) | ((uint32_t)(s[i + 2] & 0x3F) << 6) | (s[i + 3] & 0x3F); i += 4;
      if (cp < 0x10000 || cp > 0x10FFFF) return -1;
    } else return -1;
    if (cp < 0x20 || cp == 0x7F || (cp >= 0x80 && cp <= 0x9F) || cp == 0xFFFE || cp == 0xFFFF) return -1;
    if (cp < 0x10000) { if (o + 1 > cap) return -2; out[o++] = (pw_u16)cp; }
    else { if (o + 2 > cap) return -2; cp -= 0x10000; out[o++] = (pw_u16)(0xD800 + (cp >> 10)); out[o++] = (pw_u16)(0xDC00 + (cp & 0x3FF)); }
  }
  *outn = o;
  return 0;
}

pw_req_status pw_parse_request(const uint8_t *buf, size_t len, pw_request *out) {
  size_t off = 8, f;
  if (len < 8) return PW_REQ_TOO_SHORT;
  if (buf[0] != 'P' || buf[1] != 'W' || buf[2] != 'R' || buf[3] != 'Q') return PW_REQ_BAD_MAGIC;
  if (rd16(buf + 4) != PW_PROTOCOL_VERSION) return PW_REQ_BAD_VERSION;
  if (rd16(buf + 6) != PW_OP_REPLACE) return PW_REQ_BAD_OP;
  out->has_backup = 0;
  for (f = 0; f < PW_FIELDS; f++) {
    uint32_t flen;
    int r;
    if (len - off < 4) return PW_REQ_TRUNCATED_FIELD;       /* off <= len always holds here */
    flen = rd32(buf + off); off += 4;
    if (flen > PW_MAX_FIELD_BYTES) return PW_REQ_FIELD_TOO_LARGE;
    if ((size_t)flen > len - off) return PW_REQ_TRUNCATED_FIELD;
    if (flen == 0) {
      if (f < 2) return PW_REQ_EMPTY_FIELD;
      out->len[f] = 0; out->path[f][0] = 0;
    } else {
      r = utf8_to_utf16(buf + off, flen, out->path[f], PW_MAX_PATH_UNITS, &out->len[f]);
      if (r == -1) return PW_REQ_BAD_UTF8;
      if (r == -2) return PW_REQ_TOO_LONG;
      out->path[f][out->len[f]] = 0;
      if (f == 2) out->has_backup = 1;
    }
    off += flen;
  }
  if (off != len) return PW_REQ_TRAILING_BYTES;
  return PW_REQ_OK;
}

const char *pw_req_status_token(pw_req_status s) {
  switch (s) {
    case PW_REQ_OK: return "ok";
    case PW_REQ_TOO_SHORT: return "too-short";
    case PW_REQ_BAD_MAGIC: return "bad-magic";
    case PW_REQ_BAD_VERSION: return "bad-version";
    case PW_REQ_BAD_OP: return "bad-op";
    case PW_REQ_TRUNCATED_FIELD: return "truncated-field";
    case PW_REQ_FIELD_TOO_LARGE: return "field-too-large";
    case PW_REQ_EMPTY_FIELD: return "empty-field";
    case PW_REQ_BAD_UTF8: return "bad-utf8";
    case PW_REQ_TOO_LONG: return "path-too-long";
    case PW_REQ_TRAILING_BYTES: return "trailing-bytes";
  }
  return "unknown";
}
