ALTER TABLE target_results ADD COLUMN protein_low_g INTEGER DEFAULT NULL CHECK (protein_low_g IS NULL OR (protein_low_g >= 0 AND protein_low_g <= protein_g));
ALTER TABLE target_results ADD COLUMN lean_scan_day TEXT DEFAULT NULL CHECK (lean_scan_day IS NULL OR date(lean_scan_day) = lean_scan_day);
