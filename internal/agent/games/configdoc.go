package games

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"
)

// A config file is edited as a document, not a dictionary: comments, blank
// lines, key order and keys we do not know must survive a round trip, because
// a game that reads its settings back would otherwise lose everything a human
// put in the file.

// DocumentLine is one line of a properties file, in file order. The JSON tags
// are the browser contract: the settings editor reads `kind` and `lines`.
type DocumentLine struct {
	Kind  string `json:"kind"` // comment, blank, entry, other
	Text  string `json:"text,omitempty"`
	Key   string `json:"key,omitempty"`
	Value string `json:"value,omitempty"`
	Raw   string `json:"raw,omitempty"`
}

type PropertiesDocument struct {
	Format string         `json:"format"`
	Lines  []DocumentLine `json:"lines"`
}

var entryPattern = regexp.MustCompile(`^([^=:#!][^=:]*?)\s*[=:]\s*(.*)$`)

func ParseProperties(text string) PropertiesDocument {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	raw := strings.Split(text, "\n")
	lines := make([]DocumentLine, 0, len(raw))
	for _, line := range raw {
		trimmed := strings.TrimSpace(line)
		switch {
		case trimmed == "":
			lines = append(lines, DocumentLine{Kind: "blank"})
		case strings.HasPrefix(trimmed, "#") || strings.HasPrefix(trimmed, "!"):
			lines = append(lines, DocumentLine{Kind: "comment", Text: line})
		default:
			match := entryPattern.FindStringSubmatch(line)
			if match == nil {
				lines = append(lines, DocumentLine{Kind: "other", Text: line})
				continue
			}
			lines = append(lines, DocumentLine{Kind: "entry", Key: match[1], Value: match[2], Raw: line})
		}
	}
	return PropertiesDocument{Format: "properties", Lines: lines}
}

type Entry struct {
	Key   string
	Value string
}

func EntriesOf(document PropertiesDocument) []Entry {
	var entries []Entry
	for _, line := range document.Lines {
		if line.Kind == "entry" {
			entries = append(entries, Entry{Key: line.Key, Value: line.Value})
		}
	}
	return entries
}

// UpdateProperties changes only the entries named in values; every other line
// is written back unchanged. A key that is not in the file yet is appended at
// the end, in sorted order so the output is deterministic.
func UpdateProperties(document PropertiesDocument, values map[string]string) (PropertiesDocument, error) {
	for key, value := range values {
		if strings.ContainsAny(key, "\r\n=:") || strings.HasPrefix(key, "#") || strings.HasPrefix(key, "!") ||
			strings.ContainsAny(value, "\r\n") {
			return PropertiesDocument{}, fmt.Errorf(
				"A setting cannot contain a line break, and its name cannot contain \"=\" or \":\".",
			)
		}
	}
	seen := map[string]bool{}
	lines := make([]DocumentLine, 0, len(document.Lines))
	for _, line := range document.Lines {
		value, wanted := values[line.Key]
		if line.Kind != "entry" || !wanted {
			lines = append(lines, line)
			continue
		}
		// Every occurrence is changed: a duplicated key otherwise keeps its old
		// value on the last line, and the game reads the last one.
		seen[line.Key] = true
		line.Value = value
		line.Raw = line.Key + "=" + value
		lines = append(lines, line)
	}
	keys := make([]string, 0, len(values))
	for key := range values {
		if !seen[key] {
			keys = append(keys, key)
		}
	}
	sort.Strings(keys)
	insertAt := len(lines)
	for insertAt > 0 && lines[insertAt-1].Kind == "blank" {
		insertAt--
	}
	added := make([]DocumentLine, 0, len(keys))
	for _, key := range keys {
		added = append(added, DocumentLine{
			Kind: "entry", Key: key, Value: values[key], Raw: key + "=" + values[key],
		})
	}
	lines = append(lines[:insertAt], append(added, lines[insertAt:]...)...)
	return PropertiesDocument{Format: document.Format, Lines: lines}, nil
}

func SerializeProperties(document PropertiesDocument) string {
	lines := make([]string, 0, len(document.Lines))
	for _, line := range document.Lines {
		switch line.Kind {
		case "comment", "other":
			lines = append(lines, line.Text)
		case "entry":
			lines = append(lines, line.Raw)
		default:
			lines = append(lines, "")
		}
	}
	return strings.Join(lines, "\n")
}

// ValidateDocument checks a document of a known format and returns a plain
// sentence, or "" when it is fine.
func ValidateDocument(format, text string) string {
	if len(text) > 2*1024*1024 {
		return "The file is too large to edit here."
	}
	switch format {
	case "json":
		if !json.Valid([]byte(text)) {
			var target any
			if err := json.Unmarshal([]byte(text), &target); err != nil {
				return err.Error()
			}
		}
	case "yaml":
		var target any
		if err := yaml.Unmarshal([]byte(text), &target); err != nil {
			return err.Error()
		}
	case "properties":
		keys := map[string]bool{}
		for _, line := range ParseProperties(text).Lines {
			if line.Kind != "entry" {
				continue
			}
			if keys[line.Key] {
				return fmt.Sprintf("%q appears more than once.", line.Key)
			}
			keys[line.Key] = true
		}
	}
	return ""
}
