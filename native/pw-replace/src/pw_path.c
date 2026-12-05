/* Pure lexical path rules. Conservative on purpose: UNC, device (\\.\), extended (\\?\), relative, forward-slash, 8.3-unfriendly
 * and stream (name:stream) forms are all refused. Unicode normalisation and short (8.3) names are NOT handled: the caller
 * additionally compares the OS-resolved final path with the lexical path and refuses any difference. */
#include "pw_path.h"

static pw_u16 fold(pw_u16 c) { return (c >= 'A' && c <= 'Z') ? (pw_u16)(c + 32) : c; }

static int is_alpha(pw_u16 c) { return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z'); }

static int eq_ci_ascii(const pw_u16 *s, size_t n, const char *lit) {
  size_t i = 0;
  while (i < n && lit[i]) { if (fold(s[i]) != fold((pw_u16)(unsigned char)lit[i])) return 0; i++; }
  return i == n && lit[i] == 0;
}

static int reserved_device(const pw_u16 *s, size_t n) {
  size_t base = 0;
  while (base < n && s[base] != '.') base++;              /* name before the first dot */
  while (base > 0 && s[base - 1] == ' ') base--;          /* "CON .txt" is also CON */
  if (eq_ci_ascii(s, base, "CON") || eq_ci_ascii(s, base, "PRN") || eq_ci_ascii(s, base, "AUX") || eq_ci_ascii(s, base, "NUL") ||
      eq_ci_ascii(s, base, "CONIN$") || eq_ci_ascii(s, base, "CONOUT$")) return 1;
  if (base == 4) {
    int com = eq_ci_ascii(s, 3, "COM"), lpt = eq_ci_ascii(s, 3, "LPT");
    if (com || lpt) {
      pw_u16 d = s[3];
      if ((d >= '1' && d <= '9') || d == 0x00B9 || d == 0x00B2 || d == 0x00B3) return 1;
    }
  }
  return 0;
}

pw_path_status pw_validate_path(const pw_u16 *p, size_t n) {
  size_t i, seg_start;
  if (n == 0) return PW_PATH_EMPTY;
  if (n > PW_MAX_PATH_UNITS) return PW_PATH_TOO_LONG;
  if (n < 3 || !is_alpha(p[0]) || p[1] != ':' || p[2] != '\\') return PW_PATH_NOT_DRIVE_ABSOLUTE;
  if (n == 3) return PW_PATH_IS_ROOT;
  seg_start = 3;
  for (i = 3; i <= n; i++) {
    if (i == n || p[i] == '\\') {
      size_t sl = i - seg_start;
      if (sl == 0) return PW_PATH_EMPTY_SEGMENT;
      if (sl > PW_MAX_SEGMENT_UNITS) return PW_PATH_SEGMENT_TOO_LONG;
      if ((sl == 1 && p[seg_start] == '.') || (sl == 2 && p[seg_start] == '.' && p[seg_start + 1] == '.')) return PW_PATH_DOT_SEGMENT;
      if (p[i - 1] == '.' || p[i - 1] == ' ') return PW_PATH_TRAILING_DOT_SPACE;
      if (reserved_device(p + seg_start, sl)) return PW_PATH_RESERVED_NAME;
      seg_start = i + 1;
    } else {
      pw_u16 c = p[i];
      if (c == ':') return PW_PATH_STREAM_SYNTAX;
      if (c < 0x20 || c == '<' || c == '>' || c == '"' || c == '/' || c == '|' || c == '?' || c == '*') return PW_PATH_ILLEGAL_CHAR;
    }
  }
  return PW_PATH_OK;
}

const char *pw_path_status_token(pw_path_status s) {
  switch (s) {
    case PW_PATH_OK: return "ok";
    case PW_PATH_EMPTY: return "empty-path";
    case PW_PATH_TOO_LONG: return "path-too-long";
    case PW_PATH_NOT_DRIVE_ABSOLUTE: return "not-drive-absolute";
    case PW_PATH_IS_ROOT: return "is-root";
    case PW_PATH_EMPTY_SEGMENT: return "empty-segment";
    case PW_PATH_DOT_SEGMENT: return "dot-segment";
    case PW_PATH_ILLEGAL_CHAR: return "illegal-char";
    case PW_PATH_STREAM_SYNTAX: return "stream-syntax";
    case PW_PATH_TRAILING_DOT_SPACE: return "trailing-dot-or-space";
    case PW_PATH_RESERVED_NAME: return "reserved-name";
    case PW_PATH_SEGMENT_TOO_LONG: return "segment-too-long";
  }
  return "unknown";
}

size_t pw_last_sep(const pw_u16 *p, size_t n) {
  size_t i = n;
  while (i > 0) { i--; if (p[i] == '\\') return i; }
  return (size_t)-1;
}

int pw_same_dir(const pw_u16 *a, size_t na, const pw_u16 *b, size_t nb) {
  size_t sa = pw_last_sep(a, na), sb = pw_last_sep(b, nb), i;
  if (sa == (size_t)-1 || sb == (size_t)-1 || sa != sb) return 0;
  for (i = 0; i < sa; i++) if (fold(a[i]) != fold(b[i])) return 0;
  return 1;
}

int pw_same_name(const pw_u16 *a, size_t na, const pw_u16 *b, size_t nb) {
  size_t sa = pw_last_sep(a, na), sb = pw_last_sep(b, nb), i;
  size_t la, lb;
  if (sa == (size_t)-1 || sb == (size_t)-1) return 0;
  la = na - sa - 1; lb = nb - sb - 1;
  if (la != lb) return 0;
  for (i = 0; i < la; i++) if (fold(a[sa + 1 + i]) != fold(b[sb + 1 + i])) return 0;
  return 1;
}

int pw_has_suffix_ci(const pw_u16 *p, size_t n, const char *suf) {
  size_t sl = 0, i;
  while (suf[sl]) sl++;
  if (n < sl) return 0;
  for (i = 0; i < sl; i++) if (fold(p[n - sl + i]) != fold((pw_u16)(unsigned char)suf[i])) return 0;
  return 1;
}

int pw_is_temp_name(const pw_u16 *p, size_t n) {
  /* final name must end with ".pw-" + 16 lowercase hex + ".tmp" and have at least one character before that */
  size_t sep = pw_last_sep(p, n), name_start, name_len, i;
  if (sep == (size_t)-1) return 0;
  name_start = sep + 1; name_len = n - name_start;
  if (name_len < 1 + 4 + 16 + 4) return 0;
  if (!pw_has_suffix_ci(p, n, ".tmp") || p[n - 4] != '.' || p[n - 3] != 't' || p[n - 2] != 'm' || p[n - 1] != 'p') return 0;
  for (i = 0; i < 16; i++) {
    pw_u16 c = p[n - 4 - 16 + i];
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return 0;
  }
  return p[n - 4 - 16 - 4] == '.' && p[n - 4 - 16 - 3] == 'p' && p[n - 4 - 16 - 2] == 'w' && p[n - 4 - 16 - 1] == '-';
}
