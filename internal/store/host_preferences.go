package store

const supplierSwitchWarning = "supplier_switch_warning"

// SupplierSwitchWarning defaults to enabled on hosts without a saved choice.
func (s *Store) SupplierSwitchWarning() (bool, error) {
	var enabled bool
	err := s.db.QueryRow("SELECT COALESCE((SELECT value FROM host_preferences WHERE key=?),1)", supplierSwitchWarning).Scan(&enabled)
	return enabled, err
}

func (s *Store) SetSupplierSwitchWarning(enabled bool) error {
	_, err := s.db.Exec(`INSERT INTO host_preferences(key,value) VALUES(?,?)
ON CONFLICT(key) DO UPDATE SET value=excluded.value`, supplierSwitchWarning, enabled)
	return err
}

const uploadLimitMiB = "upload_limit_mib"

func (s *Store) UploadLimitMiB(defaultMiB int) (int, error) {
	var limit int
	err := s.db.QueryRow("SELECT COALESCE((SELECT value FROM host_preferences WHERE key=?),?)", uploadLimitMiB, defaultMiB).Scan(&limit)
	return limit, err
}

func (s *Store) SetUploadLimitMiB(limit int) error {
	_, err := s.db.Exec(`INSERT INTO host_preferences(key,value) VALUES(?,?)
ON CONFLICT(key) DO UPDATE SET value=excluded.value`, uploadLimitMiB, limit)
	return err
}

const voiceInput = "voice_input"

// VoiceInput is the voice input settings as JSON; "" when never saved.
func (s *Store) VoiceInput() (string, error) {
	var v string
	err := s.db.QueryRow("SELECT COALESCE((SELECT value FROM host_preferences WHERE key=?),'')", voiceInput).Scan(&v)
	return v, err
}

func (s *Store) SetVoiceInput(v string) error {
	_, err := s.db.Exec(`INSERT INTO host_preferences(key,value) VALUES(?,?)
ON CONFLICT(key) DO UPDATE SET value=excluded.value`, voiceInput, v)
	return err
}

const engineHidden = "engine_hidden:"

// EngineHidden reports whether pages leave the engine out of what they offer.
func (s *Store) EngineHidden(id string) (bool, error) {
	var hidden bool
	err := s.db.QueryRow("SELECT COALESCE((SELECT value FROM host_preferences WHERE key=?),0)", engineHidden+id).Scan(&hidden)
	return hidden, err
}

func (s *Store) SetEngineHidden(id string, hidden bool) error {
	_, err := s.db.Exec(`INSERT INTO host_preferences(key,value) VALUES(?,?)
ON CONFLICT(key) DO UPDATE SET value=excluded.value`, engineHidden+id, hidden)
	return err
}
