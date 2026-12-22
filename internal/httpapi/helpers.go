package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"

	"github.com/srrma/hearth/internal/ids"
	"github.com/srrma/hearth/internal/wire"
)

type requestIDKey struct{}

func requestID(r *http.Request) string {
	if value, ok := r.Context().Value(requestIDKey{}).(string); ok {
		return value
	}
	return ""
}

const maxBodyBytes = 1024 * 1024

// readJSON decodes a request body into T. An empty body is valid when the
// caller passes a zero value through.
func readJSON[T any](r *http.Request) (T, error) {
	var value T
	limited := http.MaxBytesReader(nil, r.Body, maxBodyBytes)
	decoder := json.NewDecoder(limited)
	if err := decoder.Decode(&value); err != nil {
		if errors.Is(err, io.EOF) {
			return value, nil
		}
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			return value, apiError(http.StatusRequestEntityTooLarge, "TOO_LARGE",
				"That was too much for Hearth to take in one request. Send a smaller file.")
		}
		return value, badRequest("VALIDATION_FAILED", "Some of the details Hearth received were not usable.")
	}
	return value, nil
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if value == nil {
		return
	}
	_ = json.NewEncoder(w).Encode(value)
}

// writeFailure renders one APIError in the documented shape.
func (s *Server) writeFailure(w http.ResponseWriter, r *http.Request, err error) {
	failure := failureFor(err)
	if failure.Status == 0 {
		failure.Status = http.StatusInternalServerError
	}
	if retry, ok := failure.Extra["retryAfterSeconds"].(int); ok && retry > 0 {
		w.Header().Set("Retry-After", itoa(retry))
	}
	body := map[string]any{
		"code": failure.Code, "message": failure.Message, "requestId": requestID(r),
	}
	if failure.Detail != "" {
		body["detail"] = failure.Detail
	}
	for key, value := range failure.Extra {
		if key == "retryAfterSeconds" {
			continue
		}
		body[key] = value
	}
	if failure.Status >= 500 && s.app.Logger != nil {
		s.app.Logger.Error("request failed", "err", err, "requestId", requestID(r))
	}
	writeJSON(w, failure.Status, wire.APIError{Error: wire.APIErrorDetail{
		Code: failure.Code, Message: failure.Message,
		Detail: failure.Detail, RequestID: requestID(r),
		Port: intField(failure.Extra, "port"), Protocol: stringField(failure.Extra, "protocol"),
		UsedBy: ptrField(failure.Extra, "usedBy"),
	}})
}

func intField(extra map[string]any, key string) int {
	if value, ok := extra[key].(int); ok {
		return value
	}
	return 0
}

func stringField(extra map[string]any, key string) string {
	if value, ok := extra[key].(string); ok {
		return value
	}
	return ""
}

func ptrField(extra map[string]any, key string) *string {
	if value, ok := extra[key].(*string); ok {
		return value
	}
	if value, ok := extra[key].(string); ok {
		return &value
	}
	return nil
}

type handlerFunc func(w http.ResponseWriter, r *http.Request) error

func (s *Server) handle(h handlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := h(w, r); err != nil {
			s.writeFailure(w, r, err)
		}
	}
}

func itoa(value int) string {
	if value == 0 {
		return "0"
	}
	negative := value < 0
	if negative {
		value = -value
	}
	digits := ""
	for value > 0 {
		digits = string(rune('0'+value%10)) + digits
		value /= 10
	}
	if negative {
		return "-" + digits
	}
	return digits
}

func atoi(value string) (int, bool) {
	if value == "" {
		return 0, false
	}
	result := 0
	for _, r := range value {
		if r < '0' || r > '9' {
			return 0, false
		}
		result = result*10 + int(r-'0')
	}
	return result, true
}

// clientIP is the address the request came from. A forwarded address is only
// trusted when the operator said a proxy they control is in front.
func (s *Server) clientIP(r *http.Request) string {
	if s.app.Config.TrustProxy {
		if forwarded := r.Header.Get("X-Forwarded-For"); forwarded != "" {
			first, _, _ := strings.Cut(forwarded, ",")
			if trimmed := strings.TrimSpace(first); trimmed != "" {
				return trimmed
			}
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func withRequestID(r *http.Request, id string) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), requestIDKey{}, id))
}

func newRequestID() string { return ids.NewID()[:6] }
