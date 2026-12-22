// Package httpapi is the Hearth web server: REST routes, the browser event
// socket and the agent hub.
package httpapi

import (
	"errors"
	"net/http"

	"github.com/srrma/hearth/internal/core"
	"github.com/srrma/hearth/internal/security"
)

// APIError is a failure with a machine code, a sentence a person can act on
// and technical detail for the log.
type APIError struct {
	Status  int
	Code    string
	Message string
	Detail  string
	Extra   map[string]any
}

func (e *APIError) Error() string { return e.Message }

func apiError(status int, code, message string) *APIError {
	return &APIError{Status: status, Code: code, Message: message}
}

func unauthenticated() *APIError {
	return apiError(http.StatusUnauthorized, "UNAUTHENTICATED", "Sign in to continue.")
}

func forbidden(message string) *APIError {
	if message == "" {
		message = "Your account cannot do that."
	}
	return apiError(http.StatusForbidden, "FORBIDDEN", message)
}

func notFound(message string) *APIError {
	if message == "" {
		message = "Hearth has nothing with that name."
	}
	return apiError(http.StatusNotFound, "NOT_FOUND", message)
}

func conflict(code, message string) *APIError {
	return apiError(http.StatusConflict, code, message)
}

func refused(code, message, detail string) *APIError {
	return &APIError{Status: http.StatusUnprocessableEntity, Code: code, Message: message, Detail: detail}
}

func badRequest(code, message string) *APIError {
	return apiError(http.StatusBadRequest, code, message)
}

// failureFor maps a domain error to the answer the API gives. Routes that need
// a different mapping can still return an *APIError themselves.
func failureFor(err error) *APIError {
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		return apiErr
	}

	var appNotFound *core.AppNotFound
	if errors.As(err, &appNotFound) {
		return apiError(http.StatusNotFound, "APP_NOT_FOUND", appNotFound.Message)
	}
	var appConflict *core.AppConflict
	if errors.As(err, &appConflict) {
		return conflict(appConflict.Code, appConflict.Message)
	}

	var stackNotFound *core.StackNotFound
	if errors.As(err, &stackNotFound) {
		return apiError(http.StatusNotFound, "STACK_NOT_FOUND", stackNotFound.Error())
	}
	var stackBusy *core.StackBusy
	if errors.As(err, &stackBusy) {
		return conflict("STACK_BUSY", stackBusy.Error())
	}
	var stackExists *core.StackExists
	if errors.As(err, &stackExists) {
		return conflict("STACK_EXISTS", stackExists.Error())
	}
	var stackReadonly *core.StackReadonly
	if errors.As(err, &stackReadonly) {
		return conflict("STACK_READONLY", stackReadonly.Error())
	}
	var stackInvalid *core.StackInvalid
	if errors.As(err, &stackInvalid) {
		return refused("STACK_INVALID", stackInvalid.Message, stackInvalid.Detail)
	}
	var stackUnavailable *core.StackUnavailable
	if errors.As(err, &stackUnavailable) {
		return &APIError{Status: http.StatusServiceUnavailable, Code: "STACKS_UNAVAILABLE",
			Message: stackUnavailable.Message, Detail: stackUnavailable.Detail}
	}
	var stackLimited *core.StackRateLimited
	if errors.As(err, &stackLimited) {
		return &APIError{Status: http.StatusTooManyRequests, Code: "RATE_LIMITED",
			Message: stackLimited.Error(), Extra: map[string]any{"retryAfterSeconds": stackLimited.RetryAfterSeconds}}
	}
	var portInUse *core.PortInUseError
	if errors.As(err, &portInUse) {
		// 422 is the documented answer for PORT_IN_USE; the body names the port.
		return &APIError{
			Status: http.StatusUnprocessableEntity, Code: "PORT_IN_USE", Message: portInUse.Error(),
			Extra: map[string]any{"port": portInUse.Port, "protocol": portInUse.Protocol, "usedBy": portInUse.UsedBy},
		}
	}

	var gameNotFound *core.GameNotFound
	if errors.As(err, &gameNotFound) {
		return apiError(http.StatusNotFound, "GAME_NOT_FOUND", gameNotFound.Error())
	}
	var gameInvalid *core.GameInvalid
	if errors.As(err, &gameInvalid) {
		return &APIError{Status: http.StatusBadRequest, Code: "GAME_INVALID", Message: gameInvalid.Message, Detail: gameInvalid.Detail}
	}
	var gameBusy *core.GameBusy
	if errors.As(err, &gameBusy) {
		return conflict("GAME_BUSY", gameBusy.Error())
	}
	var gameLimited *core.GameRateLimited
	if errors.As(err, &gameLimited) {
		return &APIError{Status: http.StatusTooManyRequests, Code: "RATE_LIMITED",
			Message: gameLimited.Error(), Extra: map[string]any{"retryAfterSeconds": gameLimited.RetryAfterSeconds}}
	}
	var consoleReadOnly *core.GameConsoleReadOnly
	if errors.As(err, &consoleReadOnly) {
		return conflict("GAME_CONSOLE_READONLY", consoleReadOnly.Error())
	}
	var consoleUnavailable *core.GameConsoleUnavailable
	if errors.As(err, &consoleUnavailable) {
		return conflict("GAME_CONSOLE_UNAVAILABLE", consoleUnavailable.Error())
	}

	var monitorNotFound *core.MonitorNotFound
	if errors.As(err, &monitorNotFound) {
		return apiError(http.StatusNotFound, "MONITOR_NOT_FOUND", monitorNotFound.Error())
	}
	var monitorInvalid *core.MonitorInvalid
	if errors.As(err, &monitorInvalid) {
		return badRequest("MONITOR_INVALID", monitorInvalid.Message)
	}
	var notificationNotFound *core.NotificationNotFound
	if errors.As(err, &notificationNotFound) {
		return apiError(http.StatusNotFound, "NOTIFICATION_NOT_FOUND", notificationNotFound.Error())
	}
	var notificationInvalid *core.NotificationInvalid
	if errors.As(err, &notificationInvalid) {
		return badRequest("NOTIFICATION_INVALID", notificationInvalid.Message)
	}
	var ruleNotFound *core.AlertRuleNotFound
	if errors.As(err, &ruleNotFound) {
		return apiError(http.StatusNotFound, "ALERT_RULE_NOT_FOUND", ruleNotFound.Error())
	}

	var weakPassword security.WeakPasswordError
	if errors.As(err, &weakPassword) {
		return refused("WEAK_PASSWORD", weakPassword.Error(), "")
	}

	return apiError(http.StatusInternalServerError, "INTERNAL_ERROR",
		"Something went wrong on the machine. Try again; if it keeps happening, check the log.")
}
