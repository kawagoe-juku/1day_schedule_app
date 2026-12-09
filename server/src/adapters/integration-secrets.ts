/** カレンダー連携のトークン（Secrets Manager の integration/{userId}/*）。実装は WBS 8.1・8.2 */
export interface IntegrationSecrets {
  /** 利用者のトークンをすべて消す（無ければ何もしない） */
  deleteAll(userId: string): Promise<void>;
}

/** 連携が未実装の間の代用：消すものが無い */
export const noIntegrationSecrets: IntegrationSecrets = { async deleteAll() {} };
