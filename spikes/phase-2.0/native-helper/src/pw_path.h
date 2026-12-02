#ifndef PW_PATH_H
#define PW_PATH_H
#include "pw_common.h"
/* Lexical validation only (no filesystem access). Accepts exactly: <ASCII letter> ':' '\' segment ('\' segment)* */
pw_path_status pw_validate_path(const pw_u16 *p, size_t n);
const char *pw_path_status_token(pw_path_status s);
/* Index of the last '\' or (size_t)-1. */
size_t pw_last_sep(const pw_u16 *p, size_t n);
/* 1 if both paths have the same parent directory text (ASCII case-insensitive; other characters must match exactly). */
int pw_same_dir(const pw_u16 *a, size_t na, const pw_u16 *b, size_t nb);
/* 1 if the final name (after the last '\') equals the other path's final name, ASCII case-insensitive. */
int pw_same_name(const pw_u16 *a, size_t na, const pw_u16 *b, size_t nb);
/* 1 if the path ends with the given ASCII suffix, case-insensitive. */
int pw_has_suffix_ci(const pw_u16 *p, size_t n, const char *ascii_suffix);
/* 1 if the final name is  <at least one char> ".pw-" <16 lowercase hex> ".tmp"  */
int pw_is_temp_name(const pw_u16 *p, size_t n);
#endif
