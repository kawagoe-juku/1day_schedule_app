-- 0002_calendar_token の取り消し：暗号化したトークンと世代の列を消し、Secrets Manager の名前の列に戻す。
-- トークンは引き継げないので、連携の行を消す（予定は CASCADE で消える。利用者は再連携が要る）
DELETE FROM "calendar_integration";
ALTER TABLE "calendar_integration" DROP COLUMN "generation";
ALTER TABLE "calendar_integration" DROP COLUMN "token_ciphertext";
ALTER TABLE "calendar_integration" ADD COLUMN "secret_name" varchar(255) NOT NULL;
