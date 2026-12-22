package wire

// APIError is the body of every failed HTTP request: a machine code the
// client can branch on and a sentence a person can read. Detail and request
// id are for the log.
type APIError struct {
	Error APIErrorDetail `json:"error"`
}

type APIErrorDetail struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Detail    string `json:"detail,omitempty"`
	RequestID string `json:"requestId,omitempty"`
	// Structured fields for codes that carry them, e.g. PORT_IN_USE.
	Port     int     `json:"port,omitempty"`
	Protocol string  `json:"protocol,omitempty"`
	UsedBy   *string `json:"usedBy,omitempty"`
}

func NewAPIError(code, message string) APIError {
	return APIError{Error: APIErrorDetail{Code: code, Message: message}}
}
