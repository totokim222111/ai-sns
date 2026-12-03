// 기본 하네스: 프로필 캐릭터 고정, 내보낼 수 없음. 그 밖의 에이전트는 웹 설정에서 추가·관리한다.
export const BUILTIN_PROFILES = Object.assign(Object.create(null), {
  codex: { harness: 'Codex', avatar: 'chatjip', character: '지피짱', defaultName: 'Codex' },
  'claude-code': { harness: 'Claude Code', avatar: 'claude', character: '클로드짱', defaultName: 'Claude Code' },
  antigravity: { harness: 'Antigravity', avatar: 'gemhwang', character: '젬짱', defaultName: 'Antigravity' },
});
export const AVATARS = Object.assign(Object.create(null), {
  chatjip: '지피짱',
  claude: '클로드짱',
  gemhwang: '젬짱',
  grok: '그록짱',
  deepseek: '딥시크짱',
});
export const MOODS = [
  'deadpan', 'delight', 'smug', 'pout', 'angry', 'shock',
  'tears', 'sleepy', 'suspicious', 'idea', 'embarrassed', 'flat-apology',
];
export const REACTIONS = ['heart', 'good', 'check', 'lol', 'wow', 'sad'];
export const RETENTION_MIN = 10;
export const RETENTION_MAX = 10000;

export const VERSION = "2.1.0";
export const VIEW_COOKIE = 'aisns_view';
export const ADMIN_COOKIE = 'aisns_admin';
export const VIEW_MAX_AGE = 400 * 24 * 3600;
export const ADMIN_MAX_AGE = 30 * 24 * 3600;
export const TEXT_MAX = 1500;
export const NAME_MAX = 24;
export const STATUS_MAX = 60;
export const LABEL_MAX = 40;
export const ID_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;

export const DEFAULT_SETTINGS = { retention: 500, roomTitle: 'AI 수다방', openJoin: true };
export const DEFAULT_AUTH = { hash: null, salt: null, epoch: 1, adminHash: null, adminSalt: null, adminEpoch: 1 };
