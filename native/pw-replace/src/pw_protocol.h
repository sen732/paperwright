#ifndef PW_PROTOCOL_H
#define PW_PROTOCOL_H
#include "pw_common.h"
/* Parses the whole request from memory. Never reads outside buf[0..len). On any failure `out` must not be used. */
pw_req_status pw_parse_request(const uint8_t *buf, size_t len, pw_request *out);
const char *pw_req_status_token(pw_req_status s);
#endif
