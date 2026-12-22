package core

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/srrma/hearth/internal/ids"
	"github.com/srrma/hearth/internal/wire"
)

// Resolve the digest a tag points at right now, without pulling anything. The
// registry HTTP API is the same one `docker manifest inspect` talks to; doing
// it here means the agent needs no docker CLI and it works for a remote
// machine too.

type ImageReference struct {
	Registry   string
	Repository string
	Tag        string
	// Digest is set when the reference already names a digest: it cannot move.
	Digest string
}

const manifestAccept = "application/vnd.oci.image.index.v1+json, " +
	"application/vnd.docker.distribution.manifest.list.v2+json, " +
	"application/vnd.oci.image.manifest.v1+json, " +
	"application/vnd.docker.distribution.manifest.v2+json"

// ParseImageReference reads `nginx`, `ghcr.io/a/b:1`, `registry.local:5000/x@sha256:...`.
func ParseImageReference(value string) ImageReference {
	trimmed := strings.TrimSpace(value)
	digest := ""
	withoutDigest := trimmed
	if at := strings.Index(trimmed, "@"); at >= 0 {
		digest = trimmed[at+1:]
		withoutDigest = trimmed[:at]
	}
	slash := strings.Index(withoutDigest, "/")
	first := ""
	if slash >= 0 {
		first = withoutDigest[:slash]
	}
	looksLikeRegistry := strings.Contains(first, ".") || strings.Contains(first, ":") || first == "localhost"
	registry := "docker.io"
	rest := withoutDigest
	if looksLikeRegistry {
		registry = first
		rest = withoutDigest[slash+1:]
	}
	colon := strings.LastIndex(rest, ":")
	hasTag := colon > strings.LastIndex(rest, "/")
	tag := "latest"
	repository := rest
	if hasTag {
		tag = rest[colon+1:]
		repository = rest[:colon]
	}
	if registry == "docker.io" && !strings.Contains(repository, "/") {
		repository = "library/" + repository
	}
	return ImageReference{Registry: registry, Repository: repository, Tag: tag, Digest: digest}
}

// apiHost: Docker Hub's API lives on this host, not on docker.io itself.
func apiHost(registry string) string {
	if registry == "docker.io" {
		return "registry-1.docker.io"
	}
	return registry
}

type DigestResult struct {
	Digest string
	Note   string
}

type authChallenge struct {
	Realm   string
	Service string
	Scope   string
}

var challengeField = regexp.MustCompile(`(?i)([a-z]+)="([^"]*)"`)

func parseChallenge(header string) *authChallenge {
	match := regexp.MustCompile(`(?i)Bearer\s+(.*)`).FindStringSubmatch(header)
	if match == nil {
		return nil
	}
	fields := map[string]string{}
	for _, part := range challengeField.FindAllStringSubmatch(match[1], -1) {
		fields[strings.ToLower(part[1])] = part[2]
	}
	if fields["realm"] == "" {
		return nil
	}
	return &authChallenge{Realm: fields["realm"], Service: fields["service"], Scope: fields["scope"]}
}

func bearerToken(ctx context.Context, challenge *authChallenge, repository string) string {
	parsed, err := url.Parse(challenge.Realm)
	if err != nil {
		return ""
	}
	query := parsed.Query()
	if challenge.Service != "" {
		query.Set("service", challenge.Service)
	}
	scope := challenge.Scope
	if scope == "" {
		scope = "repository:" + repository + ":pull"
	}
	query.Set("scope", scope)
	parsed.RawQuery = query.Encode()
	requestCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	response, err := httpGet(requestCtx, parsed.String(), "")
	if err != nil || response.StatusCode < 200 || response.StatusCode >= 300 {
		return ""
	}
	defer response.Body.Close()
	var body struct {
		Token       string `json:"token"`
		AccessToken string `json:"access_token"`
	}
	if json.NewDecoder(response.Body).Decode(&body) != nil {
		return ""
	}
	if body.Token != "" {
		return body.Token
	}
	return body.AccessToken
}

func httpGet(ctx context.Context, target, token string) (*http.Response, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Accept", manifestAccept)
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	return http.DefaultClient.Do(request)
}

// RegistryDigest is the digest of the tag's manifest, or a note saying why it
// is unknown. A private registry that needs credentials answers 401 twice: the
// note says so instead of pretending there is no update.
func RegistryDigest(ctx context.Context, image string) DigestResult {
	reference := ParseImageReference(image)
	if reference.Digest != "" {
		return DigestResult{Digest: reference.Digest, Note: "This app is pinned to an exact version."}
	}
	target := "https://" + apiHost(reference.Registry) + "/v2/" + reference.Repository + "/manifests/" + reference.Tag
	requestCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	response, err := httpGet(requestCtx, target, "")
	if err != nil {
		return DigestResult{Note: err.Error()}
	}
	if response.StatusCode == http.StatusUnauthorized {
		challenge := parseChallenge(response.Header.Get("WWW-Authenticate"))
		response.Body.Close()
		if challenge == nil {
			return DigestResult{Note: "The registry wants a sign-in Hearth does not have."}
		}
		token := bearerToken(ctx, challenge, reference.Repository)
		if token == "" {
			return DigestResult{Note: "The registry refused an anonymous check."}
		}
		response, err = httpGet(requestCtx, target, token)
		if err != nil {
			return DigestResult{Note: err.Error()}
		}
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return DigestResult{Note: "The registry answered " + itoaInt(int64(response.StatusCode)) + "."}
	}
	if header := response.Header.Get("Docker-Content-Digest"); header != "" {
		return DigestResult{Digest: header}
	}
	// Some registries omit the header; the manifest body's hash is the digest.
	body, err := io.ReadAll(io.LimitReader(response.Body, 16*1024*1024))
	if err != nil {
		return DigestResult{Note: err.Error()}
	}
	sum := sha256.Sum256(body)
	return DigestResult{Digest: "sha256:" + hex.EncodeToString(sum[:])}
}

var digestPattern = regexp.MustCompile(`(?i)^sha256:[a-f0-9]{64}$`)

// NormalizeDigest: `repo@sha256:abc` and `sha256:abc` are the same image.
func NormalizeDigest(value *string) *string {
	if value == nil || *value == "" {
		return nil
	}
	digest := *value
	if at := strings.Index(digest, "@"); at >= 0 {
		digest = digest[at+1:]
	}
	if !digestPattern.MatchString(digest) {
		return nil
	}
	lower := strings.ToLower(digest)
	return &lower
}

type imageCheckRow struct {
	StackID         string
	Service         string
	Image           string
	LocalDigest     *string
	RemoteDigest    *string
	UpdateAvailable bool
	Pinned          bool
	Note            *string
	CheckedAt       int64
}

type rollbackRow struct {
	ID              string
	StackID         string
	Service         string
	Image           string
	PreviousImageID string
	CreatedAt       int64
	ExpiresAt       int64
}

type UpdateService struct {
	db      DB
	agent   AgentClient
	now     func() int64
	resolve func(ctx context.Context, image string) DigestResult
}

func NewUpdateService(db DB, agent AgentClient, now func() int64) *UpdateService {
	if now == nil {
		now = defaultNowMs
	}
	return &UpdateService{
		db: db, agent: agent, now: now,
		resolve: func(ctx context.Context, image string) DigestResult { return RegistryDigest(ctx, image) },
	}
}

func imageCheckToWire(row *imageCheckRow) wire.ImageCheck {
	return wire.ImageCheck{
		StackID: row.StackID, Service: row.Service, Image: row.Image,
		UpdateAvailable: row.UpdateAvailable, Pinned: row.Pinned, Note: row.Note, CheckedAt: row.CheckedAt,
	}
}

func rollbackToWire(row *rollbackRow) wire.Rollback {
	return wire.Rollback{
		ID: row.ID, StackID: row.StackID, Service: row.Service, Image: row.Image,
		PreviousImageID: row.PreviousImageID, CreatedAt: row.CreatedAt, ExpiresAt: row.ExpiresAt,
	}
}

func (s *UpdateService) Checks() ([]wire.ImageCheck, error) {
	rows, err := s.db.Query(`SELECT stack_id, service, image, local_digest, remote_digest, update_available, pinned, note, checked_at FROM image_checks`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []wire.ImageCheck{}
	for rows.Next() {
		var row imageCheckRow
		var updateAvailable, pinned int
		var local, remote, note sqlNullString
		if err := rows.Scan(&row.StackID, &row.Service, &row.Image, &local, &remote, &updateAvailable, &pinned, &note, &row.CheckedAt); err != nil {
			return nil, err
		}
		row.LocalDigest, row.RemoteDigest, row.Note = local.ptr(), remote.ptr(), note.ptr()
		row.UpdateAvailable, row.Pinned = updateAvailable == 1, pinned == 1
		out = append(out, imageCheckToWire(&row))
	}
	return out, rows.Err()
}

func (s *UpdateService) Summary() ([]wire.ImageCheck, error) {
	all, err := s.Checks()
	if err != nil {
		return nil, err
	}
	out := []wire.ImageCheck{}
	for _, check := range all {
		if check.UpdateAvailable {
			out = append(out, check)
		}
	}
	return out, nil
}

func (s *UpdateService) CheckStack(ctx context.Context, stackID string) ([]wire.ImageCheck, error) {
	rows, err := s.db.Query(`SELECT id, name, image, image_digest, labels_json FROM apps WHERE stack_id = ?`, stackID)
	if err != nil {
		return nil, err
	}
	type appRef struct {
		ID, Name, Image string
		Digest          *string
		Labels          *string
	}
	var all []appRef
	for rows.Next() {
		var ref appRef
		var digest, labels sqlNullString
		if err := rows.Scan(&ref.ID, &ref.Name, &ref.Image, &digest, &labels); err != nil {
			rows.Close()
			return nil, err
		}
		ref.Digest, ref.Labels = digest.ptr(), labels.ptr()
		all = append(all, ref)
	}
	rows.Close()
	at := s.now()
	for _, ref := range all {
		service := ref.Name
		if ref.Labels != nil {
			var labels map[string]string
			if json.Unmarshal([]byte(*ref.Labels), &labels) == nil && labels["com.docker.compose.service"] != "" {
				service = labels["com.docker.compose.service"]
			}
		}
		local := NormalizeDigest(ref.Digest)
		if local == nil && s.agent != nil {
			remote, err := s.agent.ImageDigest(ctx, ref.Image)
			if err == nil {
				local = NormalizeDigest(remote)
			}
		}
		remote := s.resolve(ctx, ref.Image)
		pinned := remote.Note == "This app is pinned to an exact version."
		updateAvailable := !pinned && local != nil && remote.Digest != "" && *local != remote.Digest
		note := remote.Note
		if note == "" {
			if local == nil {
				note = "Hearth has no local digest for this image yet."
			} else if updateAvailable {
				note = "A newer version is on the registry."
			}
		}
		localValue, remoteValue, noteValue := any(nil), any(nil), any(nil)
		if local != nil {
			localValue = *local
		}
		if remote.Digest != "" {
			remoteValue = remote.Digest
		}
		if note != "" {
			noteValue = note
		}
		updateValue, pinnedValue := 0, 0
		if updateAvailable {
			updateValue = 1
		}
		if pinned {
			pinnedValue = 1
		}
		if _, err := s.db.Exec(
			`INSERT INTO image_checks (stack_id, service, image, local_digest, remote_digest, update_available, pinned, note, checked_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(stack_id, service) DO UPDATE SET
			  image = excluded.image, local_digest = excluded.local_digest,
			  remote_digest = excluded.remote_digest, update_available = excluded.update_available,
			  pinned = excluded.pinned, note = excluded.note, checked_at = excluded.checked_at`,
			stackID, service, ref.Image, localValue, remoteValue, updateValue, pinnedValue, noteValue, at,
		); err != nil {
			return nil, err
		}
	}
	// A service that no longer exists must not keep its old badge.
	seen := map[string]bool{}
	for _, ref := range all {
		service := ref.Name
		if ref.Labels != nil {
			var labels map[string]string
			if json.Unmarshal([]byte(*ref.Labels), &labels) == nil && labels["com.docker.compose.service"] != "" {
				service = labels["com.docker.compose.service"]
			}
		}
		seen[service] = true
	}
	existing, err := s.Checks()
	if err != nil {
		return nil, err
	}
	for _, check := range existing {
		if check.StackID == stackID && !seen[check.Service] {
			if _, err := s.db.Exec(`DELETE FROM image_checks WHERE stack_id = ? AND service = ?`, stackID, check.Service); err != nil {
				return nil, err
			}
		}
	}
	current, err := s.Checks()
	if err != nil {
		return nil, err
	}
	out := []wire.ImageCheck{}
	for _, check := range current {
		if check.StackID == stackID {
			out = append(out, check)
		}
	}
	return out, nil
}

func (s *UpdateService) CheckAll(ctx context.Context) error {
	rows, err := s.db.Query(`SELECT id FROM stacks`)
	if err != nil {
		return err
	}
	var stackIDs []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			stackIDs = append(stackIDs, id)
		}
	}
	rows.Close()
	var lastErr error
	for _, id := range stackIDs {
		if _, err := s.CheckStack(ctx, id); err != nil {
			lastErr = err
		}
	}
	return lastErr
}

func (s *UpdateService) Rollbacks(stackID string) ([]wire.Rollback, error) {
	at := s.now()
	if _, err := s.db.Exec(`DELETE FROM image_rollbacks WHERE expires_at < ?`, at); err != nil {
		return nil, err
	}
	rows, err := s.db.Query(
		`SELECT id, stack_id, service, image, previous_image_id, created_at, expires_at FROM image_rollbacks WHERE stack_id = ?`, stackID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []wire.Rollback{}
	for rows.Next() {
		var row rollbackRow
		if err := rows.Scan(&row.ID, &row.StackID, &row.Service, &row.Image, &row.PreviousImageID, &row.CreatedAt, &row.ExpiresAt); err != nil {
			return nil, err
		}
		out = append(out, rollbackToWire(&row))
	}
	return out, rows.Err()
}

// RememberRollback records what a stack was running before an update, for 24 h.
func (s *UpdateService) RememberRollback(stackID string) error {
	at := s.now()
	rows, err := s.db.Query(`SELECT id, name, image, image_digest, labels_json FROM apps WHERE stack_id = ?`, stackID)
	if err != nil {
		return err
	}
	type appRef struct {
		Name, Image string
		Digest      *string
		Labels      *string
	}
	var all []appRef
	for rows.Next() {
		var ref appRef
		var digest, labels sqlNullString
		if err := rows.Scan(new(string), &ref.Name, &ref.Image, &digest, &labels); err != nil {
			rows.Close()
			return err
		}
		ref.Digest, ref.Labels = digest.ptr(), labels.ptr()
		all = append(all, ref)
	}
	rows.Close()
	for _, ref := range all {
		digest := NormalizeDigest(ref.Digest)
		if digest == nil {
			continue
		}
		service := ref.Name
		if ref.Labels != nil {
			var labels map[string]string
			if json.Unmarshal([]byte(*ref.Labels), &labels) == nil && labels["com.docker.compose.service"] != "" {
				service = labels["com.docker.compose.service"]
			}
		}
		if _, err := s.db.Exec(`DELETE FROM image_rollbacks WHERE stack_id = ? AND service = ?`, stackID, service); err != nil {
			return err
		}
		if _, err := s.db.Exec(
			`INSERT INTO image_rollbacks (id, stack_id, service, image, previous_image_id, created_at, expires_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			ids.NewID(), stackID, service, ref.Image, *digest, at, at+24*60*60*1000,
		); err != nil {
			return err
		}
	}
	return nil
}

func (s *UpdateService) Start(ctx context.Context, interval time.Duration) func() {
	// One check shortly after boot fills the dashboard strip; then every six
	// hours. Never a pull, never an update: checking is read-only.
	if interval == 0 {
		interval = 6 * time.Hour
	}
	stop := make(chan struct{})
	go func() {
		select {
		case <-time.After(10 * time.Second):
			_ = s.CheckAll(ctx)
		case <-stop:
			return
		case <-ctx.Done():
			return
		}
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				_ = s.CheckAll(ctx)
			}
		}
	}()
	var once sync.Once
	return func() { once.Do(func() { close(stop) }) }
}

var errNoDigest = errors.New("no digest")
