CREATE TABLE survey_forum_pages_new (
  key          TEXT NOT NULL REFERENCES survey_forum_threads(key),
  page         INTEGER NOT NULL CHECK (page >= 0),
  message_id   TEXT,
  content_hash TEXT,
  PRIMARY KEY (key, page)
);

INSERT INTO survey_forum_pages_new (key, page, message_id, content_hash)
SELECT key, page, message_id, content_hash
FROM survey_forum_pages;

DROP TABLE survey_forum_pages;

ALTER TABLE survey_forum_pages_new RENAME TO survey_forum_pages;
