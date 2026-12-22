package httpapi

import (
	"net/http"
	"time"

	"github.com/srrma/hearth/internal/security"
	"github.com/srrma/hearth/internal/wire"
)

var roleRank = map[wire.Role]int{
	wire.RoleViewer: 1, wire.RoleOperator: 2, wire.RoleAdmin: 3,
}

func roleAtLeast(role, required wire.Role) bool {
	return roleRank[role] >= roleRank[required]
}

func (s *Server) currentUser(r *http.Request) *security.SessionUser {
	cookie, err := r.Cookie(security.SessionCookie)
	if err != nil || cookie.Value == "" {
		return nil
	}
	user, err := security.ResolveSession(s.app.DB, cookie.Value, nowMs())
	if err != nil {
		return nil
	}
	return user
}

func (s *Server) requireUser(r *http.Request, required wire.Role) (*security.SessionUser, error) {
	user := s.currentUser(r)
	if user == nil {
		return nil, unauthenticated()
	}
	if required != "" && !roleAtLeast(user.Role, required) {
		return nil, forbidden("")
	}
	return user, nil
}

// requireCSRF is double submit: the readable cookie must be present and the
// header set, so a page on another origin cannot drive a change with the
// session cookie alone.
func requireCSRF(r *http.Request) error {
	// A browser sends this on every request; a page on another site says
	// cross-site, so it is refused even if something else went wrong.
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" && site != "none" {
		return forbidden("Refresh the page and try again.")
	}
	cookie, err := r.Cookie(security.CSRFCookie)
	if err != nil || cookie.Value == "" || r.Header.Get("X-Hearth-CSRF") != "1" {
		return forbidden("Refresh the page and try again.")
	}
	return nil
}

func (s *Server) isSecureRequest(r *http.Request) bool {
	if forwarded := r.Header.Get("X-Forwarded-Proto"); forwarded != "" {
		return forwarded == "https"
	}
	return r.TLS != nil
}

func (s *Server) setAuthCookies(w http.ResponseWriter, secure bool, session security.CreatedSession) {
	maxAge := int(security.SessionTTL.Seconds())
	http.SetCookie(w, &http.Cookie{
		Name: security.SessionCookie, Value: session.Token, Path: "/",
		HttpOnly: true, SameSite: http.SameSiteLaxMode, Secure: secure, MaxAge: maxAge,
	})
	http.SetCookie(w, &http.Cookie{
		Name: security.CSRFCookie, Value: session.CSRF, Path: "/",
		HttpOnly: false, SameSite: http.SameSiteLaxMode, Secure: secure, MaxAge: maxAge,
	})
}

func (s *Server) clearAuthCookies(w http.ResponseWriter) {
	for _, name := range []string{security.SessionCookie, security.CSRFCookie} {
		http.SetCookie(w, &http.Cookie{Name: name, Value: "", Path: "/", MaxAge: -1})
	}
}

func (s *Server) clientMeta(r *http.Request) (ip, userAgent string) {
	return s.clientIP(r), r.UserAgent()
}

func toPublicUser(user *security.SessionUser) wire.User {
	return wire.User{ID: user.ID, Email: user.Email, Name: user.Name, Role: user.Role}
}

func nowMs() int64 { return time.Now().UnixMilli() }
