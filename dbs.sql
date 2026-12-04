create database ocr_app;

CREATE TABLE users (
    id INT NOT NULL AUTO_INCREMENT,
    email VARCHAR(255) NOT NULL UNIQUE,
    password VARCHAR(255) NOT NULL,
    name VARCHAR(255) NOT NULL,
    PRIMARY KEY (id)
);


CREATE TABLE medicines (
    id INT NOT NULL AUTO_INCREMENT,
    user_email VARCHAR(255) DEFAULT NULL,
    name VARCHAR(255) DEFAULT NULL,
    dosage VARCHAR(255) DEFAULT NULL,
    notification_id VARCHAR(255) DEFAULT NULL,
    PRIMARY KEY (id)
);

-- Added later. index.js applies these itself at startup (ensureSchema), so
-- they are listed here for reference and for setting up a fresh database.
ALTER TABLE medicines ADD COLUMN duration VARCHAR(64) NULL;
ALTER TABLE medicines ADD COLUMN start_date DATE NULL;

CREATE TABLE dose_logs (
    id INT NOT NULL AUTO_INCREMENT,
    user_email VARCHAR(255) NOT NULL,
    medicine_id INT NOT NULL,
    dose_date DATE NOT NULL,
    slot VARCHAR(16) NOT NULL,
    status VARCHAR(16) NOT NULL,
    logged_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY one_log_per_dose (user_email, medicine_id, dose_date, slot)
);
