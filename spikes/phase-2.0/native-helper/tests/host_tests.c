/* Portable unit tests for the pure modules (protocol parser and path rules). Build and run on Linux (gcc/clang) and on Windows
 * (w64devkit gcc). A failure prints the check and exits 1. These tests do NOT exercise any Windows file API. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "../src/pw_path.h"
#include "../src/pw_protocol.h"

static int g_fail = 0, g_run = 0;
#define CHECK(cond) do { g_run++; if (!(cond)) { g_fail++; printf("FAIL line %d: %s\n", __LINE__, #cond); } } while (0)

static size_t w(const char *ascii, pw_u16 *out) { size_t n = 0; while (ascii[n]) { out[n] = (pw_u16)(unsigned char)ascii[n]; n++; } out[n] = 0; return n; }
static pw_path_status vp(const char *s) { pw_u16 b[400]; size_t n = w(s, b); return pw_validate_path(b, n); }

/* request builder */
static size_t put32(uint8_t *p, uint32_t v) { p[0] = v & 255; p[1] = (v >> 8) & 255; p[2] = (v >> 16) & 255; p[3] = (v >> 24) & 255; return 4; }
static size_t build(uint8_t *b, unsigned ver, unsigned op, const char *f0, const char *f1, const char *f2) {
  size_t o = 0; const char *f[3]; int i;
  memcpy(b, "PWRQ", 4); o = 4; b[o++] = ver & 255; b[o++] = ver >> 8; b[o++] = op & 255; b[o++] = op >> 8;
  f[0] = f0; f[1] = f1; f[2] = f2;
  for (i = 0; i < 3; i++) { size_t l = strlen(f[i]); o += put32(b + o, (uint32_t)l); memcpy(b + o, f[i], l); o += l; }
  return o;
}
static pw_request g_req;

int main(void) {
  uint8_t b[2048]; size_t n;
  /* ---- paths: accepted ---- */
  CHECK(vp("C:\\a.pdf") == PW_PATH_OK);
  CHECK(vp("c:\\Users\\Sen\\My Docs\\file name.pdf") == PW_PATH_OK);
  CHECK(vp("D:\\a b  c\\x.y.pdf") == PW_PATH_OK);
  /* ---- paths: refused ---- */
  CHECK(vp("") == PW_PATH_EMPTY);
  CHECK(vp("a.pdf") == PW_PATH_NOT_DRIVE_ABSOLUTE);
  CHECK(vp("C:a.pdf") == PW_PATH_NOT_DRIVE_ABSOLUTE);
  CHECK(vp("C:/a.pdf") == PW_PATH_NOT_DRIVE_ABSOLUTE);
  CHECK(vp("\\\\?\\C:\\a.pdf") == PW_PATH_NOT_DRIVE_ABSOLUTE);
  CHECK(vp("\\\\.\\C:\\a.pdf") == PW_PATH_NOT_DRIVE_ABSOLUTE);
  CHECK(vp("\\\\server\\share\\a.pdf") == PW_PATH_NOT_DRIVE_ABSOLUTE);
  CHECK(vp("1:\\a.pdf") == PW_PATH_NOT_DRIVE_ABSOLUTE);
  CHECK(vp("C:\\") == PW_PATH_IS_ROOT);
  CHECK(vp("C:\\a\\\\b.pdf") == PW_PATH_EMPTY_SEGMENT);
  CHECK(vp("C:\\a\\") == PW_PATH_EMPTY_SEGMENT);
  CHECK(vp("C:\\a\\.\\b.pdf") == PW_PATH_DOT_SEGMENT);
  CHECK(vp("C:\\a\\..\\b.pdf") == PW_PATH_DOT_SEGMENT);
  CHECK(vp("C:\\a.pdf.") == PW_PATH_TRAILING_DOT_SPACE);
  CHECK(vp("C:\\a.pdf ") == PW_PATH_TRAILING_DOT_SPACE);
  CHECK(vp("C:\\dir.\\a.pdf") == PW_PATH_TRAILING_DOT_SPACE);
  CHECK(vp("C:\\a.pdf:evil") == PW_PATH_STREAM_SYNTAX);
  CHECK(vp("C:\\a.pdf::$DATA") == PW_PATH_STREAM_SYNTAX);
  CHECK(vp("C:\\a*.pdf") == PW_PATH_ILLEGAL_CHAR);
  CHECK(vp("C:\\a?.pdf") == PW_PATH_ILLEGAL_CHAR);
  CHECK(vp("C:\\a<b>.pdf") == PW_PATH_ILLEGAL_CHAR);
  CHECK(vp("C:\\a\"b.pdf") == PW_PATH_ILLEGAL_CHAR);
  CHECK(vp("C:\\a|b.pdf") == PW_PATH_ILLEGAL_CHAR);
  CHECK(vp("C:\\a/b.pdf") == PW_PATH_ILLEGAL_CHAR);
  CHECK(vp("C:\\CON") == PW_PATH_RESERVED_NAME);
  CHECK(vp("C:\\con.pdf") == PW_PATH_RESERVED_NAME);
  CHECK(vp("C:\\x\\NUL.txt.pdf") == PW_PATH_RESERVED_NAME);
  CHECK(vp("C:\\x\\Com1.pdf") == PW_PATH_RESERVED_NAME);
  CHECK(vp("C:\\x\\lpt9.pdf") == PW_PATH_RESERVED_NAME);
  CHECK(vp("C:\\x\\CON .pdf") == PW_PATH_RESERVED_NAME);
  CHECK(vp("C:\\x\\CONIN$.pdf") == PW_PATH_RESERVED_NAME);
  CHECK(vp("C:\\x\\COM0.pdf") == PW_PATH_OK);       /* COM0/LPT0 are not reserved names */
  CHECK(vp("C:\\x\\console.pdf") == PW_PATH_OK);
  CHECK(vp("C:\\x\\com10.pdf") == PW_PATH_OK);
  { pw_u16 sup[16] = { 'C', ':', '\\', 'C', 'O', 'M', 0x00B2, '.', 'p', 'd', 'f' }; CHECK(pw_validate_path(sup, 11) == PW_PATH_RESERVED_NAME); }
  { pw_u16 ctl[8] = { 'C', ':', '\\', 'a', 0x0A, '.', 'p', 'f' }; CHECK(pw_validate_path(ctl, 8) == PW_PATH_ILLEGAL_CHAR); }
  { pw_u16 uni[16] = { 'C', ':', '\\', 0x00E9, 0x65E5, 0xD83D, 0xDE00, '.', 'p', 'd', 'f' }; CHECK(pw_validate_path(uni, 11) == PW_PATH_OK); }
  { static pw_u16 big[PW_MAX_PATH_UNITS + 10]; size_t i; big[0] = 'C'; big[1] = ':'; big[2] = '\\';
    for (i = 3; i < PW_MAX_PATH_UNITS + 5; i++) big[i] = (i % 100 == 0) ? '\\' : 'a';
    CHECK(pw_validate_path(big, PW_MAX_PATH_UNITS + 5) == PW_PATH_TOO_LONG); }
  { pw_u16 seg[400]; size_t i; seg[0] = 'C'; seg[1] = ':'; seg[2] = '\\'; for (i = 3; i < 3 + 256; i++) seg[i] = 'a';
    CHECK(pw_validate_path(seg, 3 + 256) == PW_PATH_SEGMENT_TOO_LONG); CHECK(pw_validate_path(seg, 3 + 255) == PW_PATH_OK); }
  /* ---- helpers ---- */
  { pw_u16 a[100], c[100], d[100]; size_t na, nc, nd;
    na = w("C:\\Dir\\a.pdf", a); nc = w("c:\\dir\\a.pdf.pw-0123456789abcdef.tmp", c); nd = w("C:\\Dir2\\a.pdf", d);
    CHECK(pw_same_dir(a, na, c, nc) == 1); CHECK(pw_same_dir(a, na, d, nd) == 0);
    CHECK(pw_same_name(a, na, d, nd) == 1); CHECK(pw_same_name(a, na, c, nc) == 0);
    CHECK(pw_has_suffix_ci(a, na, ".PDF") == 1); CHECK(pw_has_suffix_ci(a, na, ".txt") == 0);
    CHECK(pw_is_temp_name(c, nc) == 1);
    nc = w("C:\\d\\a.pdf.pw-0123456789ABCDEF.tmp", c); CHECK(pw_is_temp_name(c, nc) == 0);   /* uppercase hex refused */
    nc = w("C:\\d\\a.pdf.pw-0123456789abcde.tmp", c); CHECK(pw_is_temp_name(c, nc) == 0);    /* 15 hex */
    nc = w("C:\\d\\a.pdf.pw-0123456789abcdef.TMP", c); CHECK(pw_is_temp_name(c, nc) == 0);
    nc = w("C:\\d\\.pw-0123456789abcdef.tmp", c); CHECK(pw_is_temp_name(c, nc) == 0);        /* nothing before the suffix */
    nc = w("C:\\d\\a.pw-0123456789abcdef.tmp", c); CHECK(pw_is_temp_name(c, nc) == 1);
    nc = w("C:\\d\\a.tmp", c); CHECK(pw_is_temp_name(c, nc) == 0); }
  /* ---- protocol ---- */
  n = build(b, 1, 1, "C:\\a.pdf", "C:\\a.pdf.pw-0123456789abcdef.tmp", ""); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_OK && g_req.has_backup == 0 && g_req.len[0] == 8);
  n = build(b, 1, 1, "C:\\a.pdf", "C:\\t.pw-0123456789abcdef.tmp", "C:\\a (backup).pdf"); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_OK && g_req.has_backup == 1);
  CHECK(pw_parse_request(b, 0, &g_req) == PW_REQ_TOO_SHORT);
  CHECK(pw_parse_request(b, 7, &g_req) == PW_REQ_TOO_SHORT);
  n = build(b, 1, 1, "a", "b", "c"); b[0] = 'X'; CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_BAD_MAGIC);
  n = build(b, 2, 1, "a", "b", "c"); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_BAD_VERSION);
  n = build(b, 1, 2, "a", "b", "c"); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_BAD_OP);
  n = build(b, 1, 1, "a", "b", "c"); CHECK(pw_parse_request(b, n - 1, &g_req) == PW_REQ_TRUNCATED_FIELD);
  n = build(b, 1, 1, "a", "b", "c"); b[n++] = 0; CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_TRAILING_BYTES);
  n = build(b, 1, 1, "a", "b", "c"); put32(b + 8, 0xFFFFFFFFu); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_FIELD_TOO_LARGE);
  n = build(b, 1, 1, "a", "b", "c"); put32(b + 8, PW_MAX_FIELD_BYTES + 1); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_FIELD_TOO_LARGE);
  n = build(b, 1, 1, "a", "b", "c"); put32(b + 8, 50); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_TRUNCATED_FIELD);
  n = build(b, 1, 1, "", "b", "c"); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_EMPTY_FIELD);
  n = build(b, 1, 1, "a", "", "c"); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_EMPTY_FIELD);
  n = build(b, 1, 1, "C:\\a\n.pdf", "b", ""); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_BAD_UTF8);       /* embedded newline */
  n = build(b, 1, 1, "C:\\a\r.pdf", "b", ""); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_BAD_UTF8);
  n = build(b, 1, 1, "C:\\a\x7f.pdf", "b", ""); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_BAD_UTF8);
  n = build(b, 1, 1, "C:\\a\xC0\xAF.pdf", "b", ""); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_BAD_UTF8);  /* overlong '/' */
  n = build(b, 1, 1, "C:\\a\xED\xA0\x80.pdf", "b", ""); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_BAD_UTF8); /* surrogate */
  n = build(b, 1, 1, "C:\\a\xF4\x90\x80\x80.pdf", "b", ""); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_BAD_UTF8); /* > U+10FFFF */
  n = build(b, 1, 1, "C:\\a\xE2\x82.pdf", "b", ""); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_BAD_UTF8);   /* truncated sequence */
  n = build(b, 1, 1, "C:\\a\xC2\x85.pdf", "b", ""); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_BAD_UTF8);   /* C1 control U+0085 */
  n = build(b, 1, 1, "C:\\a\xEF\xBF\xBF.pdf", "b", ""); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_BAD_UTF8); /* U+FFFF */
  n = build(b, 1, 1, "C:\\\xC3\xA9\xE6\x97\xA5\xF0\x9F\x98\x80.pdf", "b", ""); CHECK(pw_parse_request(b, n, &g_req) == PW_REQ_OK && g_req.len[0] == 3 + 1 + 1 + 2 + 4);
  CHECK(g_req.path[0][3] == 0x00E9 && g_req.path[0][4] == 0x65E5 && g_req.path[0][5] == 0xD83D && g_req.path[0][6] == 0xDE00);
  { /* the text protocol must not be accepted */
    const char *txt = "PW1\nREPLACE\nC:\\a.pdf\nC:\\t.pw-0123456789abcdef.tmp\n\n";
    CHECK(pw_parse_request((const uint8_t *)txt, strlen(txt), &g_req) == PW_REQ_BAD_MAGIC); }
  { /* maximum-size field (all 'a') is accepted by the parser only if it decodes to <= PW_MAX_PATH_UNITS units */
    static uint8_t big[PW_MAX_REQUEST_BYTES + 16]; size_t o = 0, i;
    memcpy(big, "PWRQ", 4); o = 4; big[o++] = 1; big[o++] = 0; big[o++] = 1; big[o++] = 0;
    o += put32(big + o, PW_MAX_PATH_UNITS + 1); for (i = 0; i < PW_MAX_PATH_UNITS + 1; i++) big[o++] = 'a';
    o += put32(big + o, 1); big[o++] = 'b'; o += put32(big + o, 0);
    CHECK(pw_parse_request(big, o, &g_req) == PW_REQ_TOO_LONG);
    o = 8; o += put32(big + o, PW_MAX_PATH_UNITS); for (i = 0; i < PW_MAX_PATH_UNITS; i++) big[o++] = 'a';
    o += put32(big + o, 1); big[o++] = 'b'; o += put32(big + o, 0);
    CHECK(pw_parse_request(big, o, &g_req) == PW_REQ_OK && g_req.len[0] == PW_MAX_PATH_UNITS); }
  /* ---- tokens exist ---- */
  CHECK(strcmp(pw_req_status_token(PW_REQ_BAD_UTF8), "bad-utf8") == 0);
  CHECK(strcmp(pw_path_status_token(PW_PATH_RESERVED_NAME), "reserved-name") == 0);
  printf("host tests: %d checks, %d failed\n", g_run, g_fail);
  return g_fail ? 1 : 0;
}
