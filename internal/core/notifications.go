package core

import (
	"bytes"
	"context"
	"crypto/tls"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/smtp"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/srrma/hearth/internal/ids"
	"github.com/srrma/hearth/internal/security"
	"github.com/srrma/hearth/internal/wire"
)

type NotificationMeta struct {
	UserID *string
	IP     *string
}

type NotificationNotFound struct{}

func (e *NotificationNotFound) Error() string {
	return "That notification channel is not here. It may have been removed."
}

type NotificationInvalid struct{ Message string }

func (e *NotificationInvalid) Error() string { return e.Message }

type NotificationField struct {
	Key         string
	Label       string
	Secret      bool
	Required    bool
	Placeholder string
}

// NotificationFields is what each kind needs, and which of them are secrets
// (never sent back).
var NotificationFields = map[wire.NotificationKind][]NotificationField{
	wire.NotifyNtfy: {{Key: "url", Label: "Topic URL", Secret: true, Required: true,
		Placeholder: "https://ntfy.sh/my-hearth-topic"}},
	wire.NotifyDiscord: {{Key: "url", Label: "Webhook URL", Secret: true, Required: true,
		Placeholder: "https://discord.com/api/webhooks/…"}},
	wire.NotifySlack: {{Key: "url", Label: "Webhook URL", Secret: true, Required: true,
		Placeholder: "https://hooks.slack.com/services/…"}},
	wire.NotifyWebhook: {{Key: "url", Label: "URL", Secret: true, Required: true,
		Placeholder: "https://example.lan/hooks/hearth"}},
	wire.NotifySMTP: {
		{Key: "host", Label: "Mail server", Required: true, Placeholder: "smtp.example.lan"},
		{Key: "port", Label: "Port", Placeholder: "587"},
		{Key: "from", Label: "From address", Required: true, Placeholder: "hearth@example.lan"},
		{Key: "to", Label: "To address", Required: true, Placeholder: "you@example.lan"},
		{Key: "user", Label: "User name"},
		{Key: "pass", Label: "Password", Secret: true},
	},
	wire.NotifyApprise: {{Key: "url", Label: "Apprise URL", Secret: true, Required: true,
		Placeholder: "http://apprise:8000/notify/hearth"}},
	wire.NotifyTelegram: {
		{Key: "botToken", Label: "Bot token", Secret: true, Required: true, Placeholder: "123456:ABC…"},
		{Key: "chatId", Label: "Chat id", Required: true, Placeholder: "-1001234567890"},
	},
}

const deliveryTimeout = 10 * time.Second

func isMask(value string) bool {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return false
	}
	for _, r := range trimmed {
		if r != '•' {
			return false
		}
	}
	return true
}

// httpURL: only http(s) endpoints are dialled: a channel cannot point anywhere
// else.
func httpURL(value, label string) (string, error) {
	parsed, err := url.Parse(value)
	if err != nil || parsed.Host == "" {
		return "", &NotificationInvalid{Message: "\"" + label + "\" must be a full address starting with http:// or https://."}
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return "", &NotificationInvalid{Message: "\"" + label + "\" must start with http:// or https://."}
	}
	return parsed.String(), nil
}

func levelWord(level wire.AlertLevel) string {
	switch level {
	case wire.AlertCritical:
		return "Critical"
	case wire.AlertWarning:
		return "Warning"
	}
	return "Notice"
}

func postJSON(ctx context.Context, target string, body any) error {
	encoded, err := json.Marshal(body)
	if err != nil {
		return err
	}
	requestCtx, cancel := context.WithTimeout(ctx, deliveryTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(requestCtx, http.MethodPost, target, bytes.NewReader(encoded))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return err
	}
	response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return fmt.Errorf("The service answered %d.", response.StatusCode)
	}
	return nil
}

// deliverOne is one adapter per kind, all taking the same message.
func deliverOne(ctx context.Context, kind wire.NotificationKind, config map[string]string, message wire.NotificationMessage) error {
	link := ""
	if message.Link != "" {
		link = "\n" + message.Link
	}
	switch kind {
	case wire.NotifyNtfy:
		target, err := httpURL(config["url"], "Topic URL")
		if err != nil {
			return err
		}
		priority := "2"
		if message.Level == wire.AlertCritical {
			priority = "5"
		} else if message.Level == wire.AlertWarning {
			priority = "3"
		}
		requestCtx, cancel := context.WithTimeout(ctx, deliveryTimeout)
		defer cancel()
		request, err := http.NewRequestWithContext(requestCtx, http.MethodPost, target, strings.NewReader(message.Body+link))
		if err != nil {
			return err
		}
		request.Header.Set("Title", message.Title)
		request.Header.Set("Priority", priority)
		if message.Link != "" {
			request.Header.Set("Click", message.Link)
		}
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			return err
		}
		response.Body.Close()
		if response.StatusCode < 200 || response.StatusCode >= 300 {
			return fmt.Errorf("The service answered %d.", response.StatusCode)
		}
		return nil
	case wire.NotifyDiscord:
		target, err := httpURL(config["url"], "Webhook URL")
		if err != nil {
			return err
		}
		return postJSON(ctx, target, map[string]any{"content": "**" + message.Title + "**\n" + message.Body + link})
	case wire.NotifySlack:
		target, err := httpURL(config["url"], "Webhook URL")
		if err != nil {
			return err
		}
		return postJSON(ctx, target, map[string]any{"text": "*" + message.Title + "*\n" + message.Body + link})
	case wire.NotifyWebhook:
		target, err := httpURL(config["url"], "URL")
		if err != nil {
			return err
		}
		return postJSON(ctx, target, message)
	case wire.NotifySMTP:
		port := 587
		if parsed, err := strconv.Atoi(config["port"]); err == nil && parsed > 0 {
			port = parsed
		}
		body := levelWord(message.Level) + ": " + message.Body
		if message.Link != "" {
			body += "\n\n" + message.Link
		}
		return sendMail(mail{
			Host: config["host"], Port: port, From: config["from"], To: config["to"],
			User: config["user"], Pass: config["pass"], Subject: "[Hearth] " + message.Title, Body: body,
		})
	case wire.NotifyApprise:
		target, err := httpURL(config["url"], "Apprise URL")
		if err != nil {
			return err
		}
		kind := string(message.Level)
		if message.Level == wire.AlertInfo {
			kind = "info"
		}
		return postJSON(ctx, target, map[string]any{"title": message.Title, "body": message.Body, "type": kind})
	case wire.NotifyTelegram:
		token := strings.TrimSpace(config["botToken"])
		for _, r := range token {
			ok := r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == ':' || r == '_' || r == '-'
			if !ok {
				return &NotificationInvalid{Message: "\"Bot token\" does not look like a bot token."}
			}
		}
		if token == "" {
			return &NotificationInvalid{Message: "\"Bot token\" does not look like a bot token."}
		}
		return postJSON(ctx, "https://api.telegram.org/bot"+token+"/sendMessage", map[string]any{
			"chat_id":                  config["chatId"],
			"text":                     message.Title + "\n\n" + message.Body + link,
			"disable_web_page_preview": true,
		})
	}
	return errors.New("That kind of channel is not supported.")
}

type mail struct {
	Host, From, To, User, Pass, Subject, Body string
	Port                                      int
}

func sendMail(message mail) error {
	if message.Host == "" || message.From == "" || message.To == "" {
		return errors.New("The mail server, from and to addresses are needed.")
	}
	header := func(value string) string {
		return strings.NewReplacer("\r", " ", "\n", " ").Replace(value)
	}
	payload := "From: " + header(message.From) + "\r\n" +
		"To: " + header(message.To) + "\r\n" +
		"Subject: " + header(message.Subject) + "\r\n" +
		"MIME-Version: 1.0\r\n" +
		"Content-Type: text/plain; charset=utf-8\r\n\r\n" +
		strings.ReplaceAll(message.Body, "\n", "\r\n")
	address := net.JoinHostPort(message.Host, strconv.Itoa(message.Port))
	timeout := deliveryTimeout

	if message.Port == 465 {
		conn, err := tls.DialWithDialer(&net.Dialer{Timeout: timeout}, "tcp", address,
			&tls.Config{ServerName: message.Host})
		if err != nil {
			return err
		}
		client, err := smtp.NewClient(conn, message.Host)
		if err != nil {
			return err
		}
		defer client.Close()
		return smtpSend(client, message, payload)
	}

	conn, err := net.DialTimeout("tcp", address, timeout)
	if err != nil {
		return err
	}
	client, err := smtp.NewClient(conn, message.Host)
	if err != nil {
		return err
	}
	defer client.Close()
	if ok, _ := client.Extension("STARTTLS"); ok {
		if err := client.StartTLS(&tls.Config{ServerName: message.Host}); err != nil {
			return err
		}
	}
	return smtpSend(client, message, payload)
}

func smtpSend(client *smtp.Client, message mail, payload string) error {
	if message.User != "" {
		auth := smtp.PlainAuth("", message.User, message.Pass, message.Host)
		if err := client.Auth(auth); err != nil {
			return err
		}
	}
	if err := client.Mail(message.From); err != nil {
		return err
	}
	if err := client.Rcpt(message.To); err != nil {
		return err
	}
	writer, err := client.Data()
	if err != nil {
		return err
	}
	if _, err := writer.Write([]byte(payload)); err != nil {
		return err
	}
	if err := writer.Close(); err != nil {
		return err
	}
	return client.Quit()
}

type notificationRow struct {
	ID        string
	Name      string
	Kind      wire.NotificationKind
	Config    string
	Enabled   bool
	CreatedAt int64
}

func scanNotification(row rowScanner) (*notificationRow, error) {
	var (
		entry   notificationRow
		enabled int
	)
	if err := row.Scan(&entry.ID, &entry.Name, &entry.Kind, &entry.Config, &enabled, &entry.CreatedAt); err != nil {
		return nil, err
	}
	entry.Enabled = enabled == 1
	return &entry, nil
}

type NotificationService struct {
	db        DB
	secretKey []byte
	now       func() int64
	retryWait time.Duration
	sleep     func(time.Duration)
}

func NewNotificationService(db DB, secretKey []byte, now func() int64) *NotificationService {
	if now == nil {
		now = defaultNowMs
	}
	return &NotificationService{
		db: db, secretKey: secretKey, now: now, retryWait: 500 * time.Millisecond,
		sleep: func(d time.Duration) { time.Sleep(d) },
	}
}

func (s *NotificationService) rowOf(id string) (*notificationRow, error) {
	row := s.db.QueryRow(`SELECT id, name, kind, config, enabled, created_at FROM notifications WHERE id = ?`, id)
	entry, err := scanNotification(row)
	if err == sql.ErrNoRows || entry == nil {
		return nil, &NotificationNotFound{}
	}
	return entry, err
}

// rawConfig is the stored config with each secret field decrypted for use.
func (s *NotificationService) rawConfig(row *notificationRow) map[string]string {
	var stored map[string]string
	if err := json.Unmarshal([]byte(row.Config), &stored); err != nil {
		return map[string]string{}
	}
	secretKeys := map[string]bool{}
	for _, field := range NotificationFields[row.Kind] {
		if field.Secret {
			secretKeys[field.Key] = true
		}
	}
	config := map[string]string{}
	for key, value := range stored {
		if !secretKeys[key] {
			config[key] = value
			continue
		}
		if plain, err := security.DecryptSecret(s.secretKey, value); err == nil {
			config[key] = plain
		} else {
			config[key] = ""
		}
	}
	return config
}

func (s *NotificationService) toWire(row *notificationRow) wire.Notification {
	config := s.rawConfig(row)
	for _, field := range NotificationFields[row.Kind] {
		if field.Secret && config[field.Key] != "" {
			config[field.Key] = maskValue
		}
	}
	return wire.Notification{
		ID: row.ID, Name: row.Name, Kind: row.Kind, Enabled: row.Enabled,
		Config: config, CreatedAt: row.CreatedAt,
	}
}

func (s *NotificationService) checkConfig(kind wire.NotificationKind, config map[string]string) error {
	for _, field := range NotificationFields[kind] {
		if field.Required && strings.TrimSpace(config[field.Key]) == "" {
			return &NotificationInvalid{Message: "\"" + field.Label + "\" is needed for this kind of channel."}
		}
	}
	return nil
}

func (s *NotificationService) storeConfig(kind wire.NotificationKind, incoming, previous map[string]string) (string, error) {
	stored := map[string]string{}
	for _, field := range NotificationFields[kind] {
		value := incoming[field.Key]
		if value == "" && previous != nil {
			value = previous[field.Key]
		}
		if value == "" {
			continue
		}
		// A masked value sent back unchanged keeps the stored secret.
		plain := value
		if isMask(value) {
			plain = previous[field.Key]
		}
		if plain == "" {
			continue
		}
		if field.Secret {
			encrypted, err := security.EncryptSecret(s.secretKey, plain)
			if err != nil {
				return "", err
			}
			stored[field.Key] = encrypted
		} else {
			stored[field.Key] = plain
		}
	}
	raw := map[string]string{}
	for key, value := range stored {
		secret := false
		for _, field := range NotificationFields[kind] {
			if field.Key == key && field.Secret {
				secret = true
			}
		}
		if !secret {
			raw[key] = value
			continue
		}
		if plain, err := security.DecryptSecret(s.secretKey, value); err == nil {
			raw[key] = plain
		}
	}
	if err := s.checkConfig(kind, raw); err != nil {
		return "", err
	}
	encoded, err := json.Marshal(stored)
	return string(encoded), err
}

func (s *NotificationService) List() ([]wire.Notification, error) {
	rows, err := s.db.Query(`SELECT id, name, kind, config, enabled, created_at FROM notifications`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []wire.Notification{}
	for rows.Next() {
		entry, err := scanNotification(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, s.toWire(entry))
	}
	return out, rows.Err()
}

func (s *NotificationService) Create(ctx context.Context, input wire.CreateNotificationRequest, meta NotificationMeta) (wire.Notification, error) {
	config, err := s.storeConfig(input.Kind, input.Config, nil)
	if err != nil {
		return wire.Notification{}, err
	}
	id := ids.NewID()
	createdAt := s.now()
	enabled := 1
	if input.Enabled != nil && !*input.Enabled {
		enabled = 0
	}
	if _, err := s.db.Exec(
		`INSERT INTO notifications (id, name, kind, config, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
		id, input.Name, input.Kind, config, enabled, createdAt,
	); err != nil {
		return wire.Notification{}, err
	}
	_ = WriteAudit(s.db, AuditEntry{
		UserID: meta.UserID, Action: "notification.create", Target: &input.Name,
		Detail: map[string]any{"providerId": id, "kind": input.Kind}, IP: meta.IP,
	})
	row, err := s.rowOf(id)
	if err != nil {
		return wire.Notification{}, err
	}
	return s.toWire(row), nil
}

func (s *NotificationService) Update(ctx context.Context, id string, input wire.UpdateNotificationRequest, meta NotificationMeta) (wire.Notification, error) {
	row, err := s.rowOf(id)
	if err != nil {
		return wire.Notification{}, err
	}
	config := row.Config
	if input.Config != nil {
		config, err = s.storeConfig(row.Kind, *input.Config, s.rawConfig(row))
		if err != nil {
			return wire.Notification{}, err
		}
	}
	if input.Name != nil {
		if _, err := s.db.Exec(`UPDATE notifications SET name = ? WHERE id = ?`, *input.Name, id); err != nil {
			return wire.Notification{}, err
		}
	}
	if input.Enabled != nil {
		enabled := 0
		if *input.Enabled {
			enabled = 1
		}
		if _, err := s.db.Exec(`UPDATE notifications SET enabled = ? WHERE id = ?`, enabled, id); err != nil {
			return wire.Notification{}, err
		}
	}
	if input.Config != nil {
		if _, err := s.db.Exec(`UPDATE notifications SET config = ? WHERE id = ?`, config, id); err != nil {
			return wire.Notification{}, err
		}
	}
	name := row.Name
	if input.Name != nil {
		name = *input.Name
	}
	_ = WriteAudit(s.db, AuditEntry{
		UserID: meta.UserID, Action: "notification.update", Target: &name,
		Detail: map[string]any{"providerId": id, "kind": row.Kind}, IP: meta.IP,
	})
	updated, err := s.rowOf(id)
	if err != nil {
		return wire.Notification{}, err
	}
	return s.toWire(updated), nil
}

func (s *NotificationService) Remove(id string, meta NotificationMeta) error {
	row, err := s.rowOf(id)
	if err != nil {
		return err
	}
	if _, err := s.db.Exec(`DELETE FROM notifications WHERE id = ?`, id); err != nil {
		return err
	}
	return WriteAudit(s.db, AuditEntry{
		UserID: meta.UserID, Action: "notification.remove", Target: &row.Name,
		Detail: map[string]any{"providerId": id, "kind": row.Kind}, IP: meta.IP,
	})
}

func (s *NotificationService) deliver(ctx context.Context, row *notificationRow, message wire.NotificationMessage) wire.NotificationDelivery {
	config := s.rawConfig(row)
	attempts := 0
	var lastErr error
	for attempts < 3 {
		attempts++
		if err := deliverOne(ctx, row.Kind, config, message); err == nil {
			_ = WriteAudit(s.db, AuditEntry{
				Action: "notification.sent", Target: &row.Name,
				Detail: map[string]any{"providerId": row.ID, "kind": row.Kind, "attempts": attempts},
			})
			return wire.NotificationDelivery{ProviderID: row.ID, ProviderName: row.Name, OK: true, Attempts: attempts}
		} else {
			lastErr = err
			if attempts < 3 {
				s.sleep(s.retryWait * time.Duration(attempts))
			}
		}
	}
	errorText := "The service did not answer."
	if lastErr != nil {
		errorText = lastErr.Error()
	}
	_ = WriteAudit(s.db, AuditEntry{
		Action: "notification.failed", Target: &row.Name,
		Detail: map[string]any{"providerId": row.ID, "kind": row.Kind, "attempts": attempts, "error": errorText},
	})
	return wire.NotificationDelivery{
		ProviderID: row.ID, ProviderName: row.Name, OK: false, Attempts: attempts, Error: &errorText,
	}
}

// Send delivers one message through every enabled channel and reports each
// result.
func (s *NotificationService) Send(ctx context.Context, message wire.NotificationMessage) ([]wire.NotificationDelivery, error) {
	rows, err := s.db.Query(`SELECT id, name, kind, config, enabled, created_at FROM notifications WHERE enabled = 1`)
	if err != nil {
		return nil, err
	}
	var all []*notificationRow
	for rows.Next() {
		if entry, err := scanNotification(rows); err == nil {
			all = append(all, entry)
		}
	}
	rows.Close()
	results := make([]wire.NotificationDelivery, 0, len(all))
	for _, row := range all {
		results = append(results, s.deliver(ctx, row, message))
	}
	return results, nil
}

// Test sends through one channel, for the page's Test button.
func (s *NotificationService) Test(ctx context.Context, id string, meta NotificationMeta) (wire.NotificationDelivery, error) {
	row, err := s.rowOf(id)
	if err != nil {
		return wire.NotificationDelivery{}, err
	}
	result := s.deliver(ctx, row, wire.NotificationMessage{
		Level: wire.AlertInfo, Title: "Hearth test message",
		Body: "This is a test from Hearth. If you can read it, \"" + row.Name + "\" works.",
	})
	_ = WriteAudit(s.db, AuditEntry{
		UserID: meta.UserID, Action: "notification.test", Target: &row.Name,
		Detail: map[string]any{"providerId": id, "ok": result.OK}, IP: meta.IP,
	})
	return result, nil
}
