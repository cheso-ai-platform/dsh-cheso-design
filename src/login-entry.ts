const PREFIX = 'dsh-cheso-';
const SLUG = '[a-z0-9]+(?:[-._][a-z0-9]+)*';
const packageName = new RegExp(`^${PREFIX}${SLUG}$`);

export type LoginEntry = `dsh-cheso-${string}`;
const DEFAULT_LOGIN_ENTRY: LoginEntry = 'dsh-cheso-design';
export const OAUTH_CLIENT_NAME_PREFIX = 'DSH Cheso ';

type BundleInventory = {
  listBundles(): Promise<readonly {
    name: string;
    enabled: boolean;
    rows: readonly { rowId: string; moduleName: string; entryId?: string }[];
  }[]>;
};

export function isLoginEntry(value: unknown): value is LoginEntry {
  return typeof value === 'string' && packageName.test(value);
}

/** 统一完整包名和历史授权卡中的短入口标识。 */
export function parseLoginEntry(value: unknown): LoginEntry | undefined {
  if (typeof value !== 'string') return;
  const name = value.toLowerCase();
  if (name === 'design' || name === 'ppt') return `${PREFIX}${name}`;
  if (isLoginEntry(name)) return name;
}

/** 仅在 DSH 启用了唯一的 Cheso 入口时，以该入口发起对话授权。 */
export async function chatLoginEntry(inventory?: BundleInventory): Promise<LoginEntry> {
  if (!inventory) return DEFAULT_LOGIN_ENTRY;
  try {
    const bundles = await inventory.listBundles();
    const entries = bundles.flatMap(({ enabled, name, rows }) =>
      enabled && isLoginEntry(name) && rows.some(row =>
        row.rowId === 'cheso' && row.moduleName === DEFAULT_LOGIN_ENTRY && row.entryId !== undefined)
        ? [name] : []);
    return entries.length === 1 ? entries[0] : DEFAULT_LOGIN_ENTRY;
  } catch {
    return DEFAULT_LOGIN_ENTRY;
  }
}

/** 将包名后缀转换为授权页的客户端名称。 */
export function oauthClientName(entry: LoginEntry = DEFAULT_LOGIN_ENTRY): `${typeof OAUTH_CLIENT_NAME_PREFIX}${string}` {
  const words = entry.slice(PREFIX.length).split(/[-._]/u);
  const title = words.map(word => word === 'ppt' ? 'PPT' : word.charAt(0).toUpperCase() + word.slice(1));
  return `${OAUTH_CLIENT_NAME_PREFIX}${title.join(' ')}`;
}
