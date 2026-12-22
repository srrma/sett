package collect

import (
	"strconv"
	"strings"
)

func splitLines(text string) []string {
	return strings.Split(text, "\n")
}

// cutField splits off the first whitespace-separated token.
func cutField(line string) (name, rest string, ok bool) {
	line = strings.TrimLeft(line, " \t")
	if line == "" {
		return "", "", false
	}
	if i := strings.IndexAny(line, " \t"); i >= 0 {
		return line[:i], strings.TrimLeft(line[i+1:], " \t"), true
	}
	return line, "", true
}

func parseUints(text string, max int) []uint64 {
	fields := strings.Fields(text)
	if max > 0 && len(fields) > max {
		fields = fields[:max]
	}
	values := make([]uint64, 0, len(fields))
	for _, field := range fields {
		value, err := strconv.ParseUint(field, 10, 64)
		if err != nil {
			values = append(values, 0)
			continue
		}
		values = append(values, value)
	}
	return values
}

func allDigits(value string) bool {
	if value == "" {
		return false
	}
	for _, r := range value {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}
