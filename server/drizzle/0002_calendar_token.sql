-- 連携トークンの保存先を、Secrets Manager（名前だけを DB に置く）から DB（暗号化した値）に変える。
-- 連携の世代（generation）も足す：連携のたびに新しい値にし、取り込みの間に連携がやり直されたかを見分ける。
-- 前提：OAuth クライアントが未登録で、連携の行はどの環境にも無い。
-- あっても Secrets Manager 側のトークンは引き継がないので、行を消して再連携してもらう（予定は CASCADE で消える）。
-- 行があった環境では、Secrets Manager の `ai-schedule-app/<stage>/integration/` で始まるシークレットを手で消す（この版からサーバには消す権限が無い）。
DELETE FROM "calendar_integration";--> statement-breakpoint
ALTER TABLE "calendar_integration" ADD COLUMN "token_ciphertext" text NOT NULL;--> statement-breakpoint
ALTER TABLE "calendar_integration" ADD COLUMN "generation" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "calendar_integration" DROP COLUMN "secret_name";
