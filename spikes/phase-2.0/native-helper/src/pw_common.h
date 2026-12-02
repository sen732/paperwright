/* Paperwright Phase 2 spike: native replace helper. Shared limits and types. EXPERIMENTAL, not production code. */
#ifndef PW_COMMON_H
#define PW_COMMON_H
#include <stddef.h>
#include <stdint.h>

typedef uint16_t pw_u16; /* one UTF-16 code unit; same width as the Windows WCHAR, so logic tests on Linux match Windows */

#define PW_PROTOCOL_VERSION 1u
#define PW_OP_REPLACE 1u
#define PW_MAX_PATH_UNITS 32000u        /* UTF-16 units per path; extended-length limit is 32767 and the helper adds a prefix */
#define PW_MAX_SEGMENT_UNITS 255u
#define PW_MAX_FIELD_BYTES 100000u      /* UTF-8 bytes per field: 32000 units need at most 96000 bytes */
#define PW_FIELDS 3u                    /* target, replacement, backup */
#define PW_MAX_REQUEST_BYTES (4u + 2u + 2u + PW_FIELDS * (4u + PW_MAX_FIELD_BYTES))

typedef enum {
  PW_REQ_OK = 0,
  PW_REQ_TOO_SHORT,
  PW_REQ_BAD_MAGIC,
  PW_REQ_BAD_VERSION,
  PW_REQ_BAD_OP,
  PW_REQ_TRUNCATED_FIELD,
  PW_REQ_FIELD_TOO_LARGE,
  PW_REQ_EMPTY_FIELD,
  PW_REQ_BAD_UTF8,
  PW_REQ_TOO_LONG,
  PW_REQ_TRAILING_BYTES
} pw_req_status;

typedef struct {
  pw_u16 path[PW_FIELDS][PW_MAX_PATH_UNITS + 1u];
  size_t len[PW_FIELDS];
  int has_backup;
} pw_request;

typedef enum {
  PW_PATH_OK = 0,
  PW_PATH_EMPTY,
  PW_PATH_TOO_LONG,
  PW_PATH_NOT_DRIVE_ABSOLUTE,
  PW_PATH_IS_ROOT,
  PW_PATH_EMPTY_SEGMENT,
  PW_PATH_DOT_SEGMENT,
  PW_PATH_ILLEGAL_CHAR,
  PW_PATH_STREAM_SYNTAX,
  PW_PATH_TRAILING_DOT_SPACE,
  PW_PATH_RESERVED_NAME,
  PW_PATH_SEGMENT_TOO_LONG
} pw_path_status;

#endif
