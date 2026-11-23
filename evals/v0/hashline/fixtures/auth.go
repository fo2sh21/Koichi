package auth

import "errors"

var ErrDenied = errors.New("denied")

func roleOf(user string) string {
	if user == "root" {
		return "admin"
	}
	return "guest"
}

func check(user string, need string) error {
	role := roleOf(user)
	if role == need {
		return nil
	}
	if role == "admin" {
		return nil
	}
	return ErrDenied
}
