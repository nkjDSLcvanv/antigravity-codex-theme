/**
 * Part 60: DOM Localization Engine (WeakMap-backed safe text & attribute translator)
 */
  // ============================================================================
  // 4. 高性能界面汉化引擎（无原型词典 + WeakMap O(1) 隔离缓存 + 单遍扫描 + 首字符分流）
  // ============================================================================
  if (window.__ag_i18n_observer) {
    try {
      window.__ag_i18n_observer.disconnect();
    } catch (e) {}
    window.__ag_i18n_observer = null;
  }

  const DICT = Object.assign(Object.create(null), boot.i18nDict || {});
  const LOWER_DICT = Object.create(null);
  for (const k in DICT) {
    const v = DICT[k];
    if (typeof v !== 'string' || !v || v === k) continue;
    if (!/\s/.test(k)) continue;
    const low = k.toLowerCase();
    if (LOWER_DICT[low] === undefined) {
      LOWER_DICT[low] = v;
    }
  }
  window.__ag_i18n_dict = DICT;

  let scanBodyFn = null;
  let i18nInitialScanDone = false;
  const I18N_OBS_OPTS = {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['title', 'aria-label', 'placeholder']
  };

  const restoreNativeArrayMap = () => {
    if (window.__ag_orig_array_map && Array.prototype.map !== window.__ag_orig_array_map) {
      try {
        Object.defineProperty(Array.prototype, 'map', {
          value: window.__ag_orig_array_map,
          writable: true,
          configurable: true,
          enumerable: false
        });
      } catch (e) {}
    }
  };

  const shouldActivateDomI18n = Boolean(
    MODULES.i18n &&
      (IS_SWARM_PLUGIN_FRAME ||
        Boolean(boot.hasUserI18nOverride) ||
        (typeof isHostZhLocale === 'function' ? !isHostZhLocale() : true))
  );

  if (shouldActivateDomI18n) {
    window.__ag_i18n_dom_active = true;
    function splitTopLevelSelectors(selStr) {
      const parts = [];
      let cur = '';
      let bracketDepth = 0;
      let parenDepth = 0;
      let quote = '';
      const s = String(selStr || '');
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (quote) {
          cur += ch;
          if (ch === quote && s[i - 1] !== '\\') quote = '';
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          cur += ch;
        } else if (ch === '[') {
          bracketDepth++;
          cur += ch;
        } else if (ch === ']') {
          if (bracketDepth > 0) bracketDepth--;
          cur += ch;
        } else if (ch === '(') {
          parenDepth++;
          cur += ch;
        } else if (ch === ')') {
          if (parenDepth > 0) parenDepth--;
          cur += ch;
        } else if (ch === ',' && bracketDepth === 0 && parenDepth === 0) {
          if (cur.trim()) parts.push(cur.trim());
          cur = '';
        } else {
          cur += ch;
        }
      }
      if (cur.trim()) parts.push(cur.trim());
      return parts;
    }

    const CONTAINER_IMMUTABLE_EXCLUDE_SELECTOR =
      'code, pre, kbd, samp, style, script, noscript, [data-markdown-root], [data-testid="user-message-content"], .agy-user-bubble:not([data-testid="rewind-request-step"] .agy-user-bubble), .prose, .markdown, [class*="chat-message"], .monaco-editor, .monaco-diff-editor, .cm-editor, .cm-content, .cm-line, .code-block, .code-line, .line-content, [class*="language-"], [data-testid="code-gutter-diff"], .xterm, #ag-live-metrics-pill, .ag-live-metrics-pill, #ag-live-metrics-tooltip, #ag-turn-metrics-tooltip, .ag-turn-metrics, #ag-quota, .ag-quota, #ag-quota-popover, .ag-quota-tt, #ag-activity-toggle-btn, #ag-activity-view, #ag-activity-options-menu, #ag-activity-tooltip, .ag-prompt-ghost-overlay, .ag-prompt-ghost-text, .ag-prompt-ghost-kbd, #ag-analytics-nav-btn, #ag-analytics-pane, #ag-settings-nav-wrap, #ag-settings-pane, #ag-settings-model-menu, #ag-settings-effort-menu, #ag-settings-font-menu';
    const TEXT_IMMUTABLE_EXCLUDE_SELECTOR = 'textarea, input, ' + CONTAINER_IMMUTABLE_EXCLUDE_SELECTOR;

    const mergedExcludeParts = splitTopLevelSelectors(DEFAULT_EXCLUDE_I18N);
    const userExcludeParts = splitTopLevelSelectors(SELECTORS.excludeI18n);
    for (let i = 0; i < userExcludeParts.length; i++) {
      if (!mergedExcludeParts.includes(userExcludeParts[i])) {
        mergedExcludeParts.push(userExcludeParts[i]);
      }
    }
    const EXCLUDE_SELECTOR = mergedExcludeParts.join(', ');
    const FORM_ATTR_EXCLUDE_SELECTOR = mergedExcludeParts
      .filter((tok) => {
        const low = tok.toLowerCase();
        return low !== 'input' && low !== 'textarea';
      })
      .join(', ');

    const immutableTextExclCache = new WeakMap();
    const immutableContainerExclCache = new WeakMap();

    // 预编译模块级正则常量，消除热路径重复编译与二次匹配
    const RE_HAS_CJK = /[\u4e00-\u9fa5]/;
    const RE_PURE_ALPHA = /^\s*[a-zA-Z]+\s*$/;
    const RE_HAS_ALPHA = /[a-zA-Z]/;
    const RE_REL_TIME = /^(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|w|mo|y|yr|yrs)\s+ago$/i;
    const REL_UNIT_MAP = {
      s: '秒',
      sec: '秒',
      secs: '秒',
      m: '分钟',
      min: '分钟',
      mins: '分钟',
      h: '小时',
      hr: '小时',
      hrs: '小时',
      d: '天',
      w: '周',
      mo: '个月',
      y: '年',
      yr: '年',
      yrs: '年'
    };
    const UNIT_MAP_SHORT = { s: '秒', m: '分钟', h: '小时', d: '天', w: '周', mo: '个月', y: '年', yr: '年' };
    const NAMED_PERIOD_MAP = { weekly: '每周', daily: '每日', monthly: '每月' };
    const MONTH_SHORT_MAP = {
      jan: 1,
      feb: 2,
      mar: 3,
      apr: 4,
      may: 5,
      jun: 6,
      jul: 7,
      aug: 8,
      sep: 9,
      oct: 10,
      nov: 11,
      dec: 12
    };
    // 客户端 main.js ($Q 权限编辑器) 在 onBlur 中硬编码判断 relatedTarget.getAttribute("aria-label") === "Cancel"
    const SKIP_ARIA_LABEL_VALUES = new Set(['Cancel']);

    const RE_PCT_LEFT = /^(\d+(?:\.\d+)?)%\s*left$/i;
    const RE_WINDOW_LIMIT_COMBINED = /^(\d+)\s*([smhd])\s+limit,\s*resets in\s+(.+)$/i;
    const RE_WINDOW_LIMIT = /^(\d+)\s*([smhd])\s+limit$/i;
    const RE_NAMED_LIMIT_RESETS = /^(Weekly|Daily|Monthly)\s+limit,\s*resets in\s+(.+)$/i;
    const RE_MODEL_NAMED_LIMIT = /^(.+?)\s+(Weekly|Daily|Monthly)\s+limit$/i;
    const RE_RESETS_IN = /^Resets in\s+(.+)$/i;
    const RE_SEARCH_GOOGLE = /^Search Google for "(.+)"$/;
    const RE_UPDATED_AT =
      /^Updated\s+(?:((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}|\d{1,2}月\d{1,2}日),\s*)?((?:上午|下午)?\s*\d{1,2}:\d{2}(?:\s*[AP]M)?)$/;

    const RE_FILES_CHANGED = /^(\d+)\s+files?\s+changed$/i;
    const RE_STEPS_CHIP = /^(\d+(?:\/\d+)?)\s+steps?$/i;
    const RE_DAYS_COUNT = /^(\d+)\s+days?$/i;
    const RE_SECONDS_COUNT = /^(\d+)\s+seconds?$/i;
    const RE_MOVE_TO_GROUP_NAMED = /^Move to Group:\s*(.+)$/i;
    const RE_REMOVE_FROM_RECENT = /^Remove\s+(.+?)\s+from\s+Recent$/i;
    const RE_SYSTEM_DEFAULT_APP = /^System default\s*\((.+)\)$/i;
    const RE_DELETE_ENTITY = /^Delete\s+(project|workspace|group|conversation)$/i;
    const RE_TOOLS = /^(\d+)\s+tools?$/i;
    const RE_TOOLS_SIGN_IN = /^(\d+)\s+tools?\s*·\s*sign in for more$/i;
    const RE_NO_CONNECTORS_MATCH = /^No connectors match\s+[“"](.+)[”"]$/i;
    const RE_CONTEXT_WINDOW_FULL = /^Context window\s+(about\s+)?(\d+)%\s+full(,\s+compacted since the last response)?$/i;
    const RE_PCT_CONTEXT_USED = /^(\d+)%\s+of the context window used$/i;
    const RE_UPLOAD_ALL_LOCAL = /^Upload all local\s*\((\d+)\)$/i;
    const RE_SHOW_N_MORE = /^Show\s+([\d,]+)\s+more(?:\s*\(([\d,]+)\s+remaining\))?$/i;
    const RE_USE_BANKED_RESET_LEFT = /^Use banked reset\s*\((\d+)\s+left\)$/i;
    const RE_BANKED_RESET_EXPIRES = /^(?:(.+?)\s+)?·\s*Expires\s+(.+?)\s*\((\d+)\s*(?:d|days?|天|日)\s+left\)$/i;
    const RE_BANKED_REDEEMED = /^Redeemed\s+([^\r\n!]{1,80})!\s*([^\r\n]{1,100}?)\s+(?:are|is)\s+back\s+to\s+100%\.?$/i;
    const RE_BANKED_N_AVAILABLE = /^(\d+)\s+(?:banked\s+resets?\s+)?available$/i;
    const RE_BANKED_N_LEFT = /^(\d+)\s+left$/i;
    const RE_CHOOSE_MODEL_FOR = /^Choose model for\s+([^\r\n]{1,60})$/;
    const RE_MODELS_FOR = /^Models for\s+([^\r\n]{1,60})$/;
    const RE_BACK_TO_MODES = /^Back to modes,\s*choose model for\s+([^\r\n]{1,60})$/i;
    const RE_CHANGE_MODE_MODEL = /^Change\s+([^\r\n]{1,60}?)\s+model,\s*currently\s+([^\r\n]+)$/;
    const RE_THINKING_EFFORT_FOR = /^Thinking effort for\s+([^\r\n]{1,80})$/;
    const RE_REVIEW_N_COMMENTS = /^Review\s+(\d+)\s+comments?$/i;
    const RE_PROCEED_PLAN_COMMENTS = /^Proceed with implementation plan and\s+(\d+)\s+comments?$/i;
    const RE_UPDATE_INTERRUPT_CONVS =
      /^You have\s+(\d+)\s+conversations in progress\.\s*Updating will interrupt them, and they will automatically resume once the update completes\.?$/i;
    const RE_UPDATE_CANCEL_CONVS =
      /^You have\s+(\d+)\s+conversations in progress\.\s*Updating will cancel them and you['’]ll need to manually restart them\.?$/i;
    const RE_N_INVITES_REVIEW = /^(\d+)\s+invites?,\s*review project invitations$/i;
    const RE_N_INVITES = /^(\d+)\s+invites?$/i;
    const RE_N_PROJECT_INVITATIONS = /^(\d+)\s+project invitations?$/i;
    const RE_INVITE_ACTION_TO = /^(Accept|Decline)\s+invitation to\s+([^\r\n]{1,100})$/;
    const RE_DECLINED_INVITE_TO = /^Declined invite to\s+([^\r\n]{1,100})$/;
    const RE_BLOCKED_OR_SLOW_EMBED = /^Blocked or slow to embed\.\s*Open it in\s+([^\r\n]{1,60}?)\s+instead\.?$/i;
    const RE_OPEN_IN_WORKSPACE = /^Open in\s+([^\r\n]{1,60})$/;
    const RE_QUEUED_SHORTCUT_HINT =
      /^((?:⌘|⌥)?[⏎↩]|(?:Ctrl\+|Alt\+)?Enter)\s+(Sends immediately|Queues after the turn|On empty prompt, sends next in queue)$/;
    const QUEUED_SHORTCUT_HINT_MAP = {
      'Sends immediately': '立即发送',
      'Queues after the turn': '当前轮次结束后排队发送',
      'On empty prompt, sends next in queue': '输入框为空时发送队列中的下一条'
    };
    const RE_ATTACH_UP_TO_FILES = /^You can attach up to (\d+) files? per message\.?$/i;
    const RE_FILE_EXCEEDS_UPLOAD = /^This file exceeds the ([^\r\n]{1,32}) upload limit\.?$/i;
    const RE_COMBINED_EXCEEDS = /^Combined attachments can['’]t exceed ([^\r\n]{1,32}) per message\.?$/i;
    const RE_FOLDER_EXCEEDS_FILES = /^The folder "([^\r\n]{1,120})" exceeds the (\d+) file upload limit\.?$/i;
    const RE_FOLDER_EXCEEDS_SIZE = /^The folder "([^\r\n]{1,120})" exceeds the ([^\r\n]{1,32}) upload limit\.?$/i;
    const RE_FOLDER_NESTED_DEEPER = /^The folder "([^\r\n]{1,120})" is nested deeper than (\d+) levels?\.?$/i;
    const RE_DIRECT_UPLOAD_LIMITS =
      /^Direct upload limits:\s*up to (\d+) files? and ([^\r\n]{1,32}) per message, or (\d+) files? per folder\.?$/i;
    const RE_FOUND_ON_COMPUTER = /^Found ([^\r\n]{1,160}) on this computer\.?$/;
    const RE_IMPORT_RULES_COUNT = /^(\d+)\s+rule items? from selected apps$/i;
    const RE_IMPORT_SKILLS_MCP_COUNT =
      /^(\d+)\s+(?:skill, MCP server, or tool|skills, MCP servers, and tools) from selected apps$/i;
    const RE_IMPORT_SESSIONS_COUNT = /^(\d+)\s+recent local sessions? from the last 30 days$/i;
    const RE_ITEMS_SELECTED = /^(\d+)\s+items? selected$/i;
    const RE_IMPORTED_N_ITEMS = /^Imported (\d+) items? into Antigravity\.?$/i;
    const RE_CHATS_ALREADY_IMPORTED =
      /^(\d+)\s+chats? (?:was|were) already imported and (?:was|were) skipped\.?$/i;
    const RE_ROOT_ITEMS_READY_IMPORT = /^([^\r\n]{1,120})\s*·\s*(\d+)\s+items? ready to import$/i;
    const RE_PLUGINS_ENV = /^Plugins environment:\s*([^\r\n]{1,80}?)(?:\s+(\(Offline\)))?$/;
    const RE_ENV_OFFLINE_OR_UNAVAIL = /^([^\r\n]{1,80})\s+is\s+(offline|unavailable)\.?$/i;
    const RE_SWITCH_TO_ENV = /^Switch to\s+([^\r\n]{1,80})$/;
    const RE_TAKE_CONTROL_OF = /^Take control of\s+([^\r\n]{1,100})$/;
    const RE_BLOCKED_BY_ORG_POLICY = /^([^\r\n]{1,100})\s+blocked by organization policy$/i;
    const RE_REORDER_MSG = /^Reorder:\s*([^\r\n]{1,160})$/;
    const RE_HOOK_TOOLS_LIST = /^Tools:\s*([^\r\n]{1,200})$/;
    const RE_PERM_COMMAND = /^Command:\s*([^\r\n]{1,200})$/;
    const RE_SETTINGS_TITLE_BAR = /^Settings\s*-\s*([^\r\n]{1,80})$/;
    const RE_SIGN_IN_FROM_PANEL = /^Sign in from the ([^\r\n]{1,60}) panel\.?$/;
    const RE_SIGN_IN_TO_USE = /^Sign in to use ([^\r\n!]{1,60})!$/;
    const RE_OPEN_NAMED_PANEL = /^Open ([^\r\n]{1,60}) panel$/;
    const RE_RESTART_TO_APPLY = /^Changes take effect after (?:restarting|relaunching)\s+(.+?)\.?$/i;
    const RE_UNTIL_TOMORROW = /^Until Tomorrow,\s*(.+?)\.?$/i;
    const RE_WINDOW_MINIMIZED = /^(.+?)\s+is minimized$/;
    const RE_SAVED_API_KEY_ENDING = /^Saved Gemini API key ending in\s+(.+)$/i;
    const RE_COULD_NOT_IMPORT_COOKIES = /^Could not import cookies for\s+(.+?)\.?$/i;
    const RE_OAUTH_ENTER_FIELD = /^Enter your\s+(.+?)\s+to continue to OAuth sign-in\.?$/i;
    const RE_TRUST_FOLDERS_IN = /^Trust folders in\s+(.+?)\?$/i;
    const RE_TRUSTED_THROUGH = /^Trusted through\s+(.+)$/i;
    const RE_UNTRUST_PATH = /^Untrust\s+(.+)$/i;
    const RE_VERIFIED_BY = /^Verified by\s+(.+)$/i;
    const RE_ALWAYS_ALLOW_APP = /^Always allow\s+(.+?)\s*\(still asks before deleting or sending\)$/i;
    const RE_NEVER_ALLOW_APP = /^Never allow\s+(.+)$/i;
    const RE_MANAGE_APP_SETTINGS = /^Manage\s+(.+?)\s+app settings\.?$/i;
    const RE_RELAUNCH_FOR = /^Relaunch\s+(.+?)\s+for\s+(.+)$/i;
    const RE_REPLACE_CRED_TITLE = /^Replace\s+(secret|environment variable):\s+(.+)$/i;
    const RE_ADD_CRED_TITLE = /^Add\s+(network secret|environment variable):\s+(.+)$/i;
    const RE_PLUGIN_PILL = /^Plugin:\s+(.+)$/;
    const RE_NO_SERVER_PORT = /^No server is listening on port\s+(\d+)\s+inside the\s+(cloud|remote)\s+workspace\. Start it, or ask the agent to, then retry\.?$/i;
    const RE_SURFACE_PROJECT_BRANCH = /^(Cloud|Remote)\s+Project\s*\((.+)\)$/;
    const RE_SIGN_IN_SURFACE = /^Sign in to\s+(.+?)\s*\((Cloud|Remote)\)$/;
    const RE_DEMOTED = /^(\d+)\s+demoted$/i;
    const RE_EXCLUDED = /^(\d+)\s+excluded$/i;
    const RE_TOOLS_EXCLUDED = /^(\d+)\s+tools?\s+excluded$/i;
    const RE_ACTIVE_CONVS = /^(\d+)\s+active\s+conversations$/i;
    const RE_UPDATES_COUNT = /^(\d+)\s+updates?$/i;
    const RE_PROJECTS_COUNT = /^(\d+)\s+projects?$/i;
    const RE_CALLS_MB = /^(\d+)\s+calls?\s*·\s*([\d.]+\s*MB)$/i;
    const RE_SEE_ALL = /^See all\s*\((\d+)\)$/i;
    const RE_SHOW_BREAKDOWNS = /^Show\s+(\d+)\s+breakdowns?$/i;
    const RE_SHOW_MORE_SUBAGENTS = /^Show\s+(\d+)\s+more\s+subagents?$/i;
    const RE_START_SUBAGENTS = /^(Starting|Started)\s+(\d+)\s+subagents?$/i;
    const RE_OPEN_SUBAGENT = /^Open Subagent:\s*([^\r\n]+)$/;
    const RE_ZIPPING_FOLDER = /^Zipping\s+(.+?)(?:…|\.\.\.)$/i;
    const RE_AUTO_UPDATED_SETUP = /^(\d+)\s+auto-updated\s*·\s*(\d+)\s+needs?\s+setup$/i;
    const RE_N_AUTO_UPDATED = /^(\d+)\s+auto-updated$/i;
    const RE_N_AUTO_UPDATED_PLUGIN_SETUP = /^(\d+)\s+auto-updated\s+plugins?\s+needs?\s+setup$/i;
    const RE_N_PLUGINS_AUTO_UPDATED = /^(\d+)\s+plugins?\s+auto-updated$/i;
    const RE_N_PLUGIN_UPDATES_AVAIL = /^(\d+)\s+plugin\s+updates?\s+available$/i;
    const RE_N_UPDATES_AVAIL = /^(\d+)\s+updates?\s+available$/i;
    const RE_N_UPDATES_FAILED = /^(\d+)\s+updates?\s+failed:\s*(.+)$/i;
    const RE_N_PLUGINS_ALL_BLOCKED = /^(\d+)\s+plugins?\.\s*All plugins in this bundle are blocked by organization policy\.?$/i;
    const RE_N_PLUGINS_REM_BLOCKED = /^(\d+)\s+plugins?\.\s*Remaining plugins are blocked by organization policy\.?$/i;
    const RE_N_PLUGINS_BLOCKED_SKIPPED = /^(\d+)\s+plugins?\s+blocked by organization policy\s+(?:is|are)\s+skipped\.?$/i;
    const RE_N_PLUGINS_ONLY = /^(\d+)\s+plugins?(\.)?$/i;
    const RE_N_REMOVED = /^(\d+)\s+removed$/i;
    const RE_N_REMOTE_DEVICES_CONN = /^(\d+)\s+remote devices?\s+connected to this computer\.?$/i;
    const RE_N_COOKIES = /^(\d+)\s+cookies?$/i;
    const RE_N_APPS = /^(\d+)\s+apps?$/i;
    const RE_PLUS_ADDED_REMOVED = /^\+(\d+)\s+added\s*·\s*(\d+)\s+removed$/i;
    const RE_PLUS_ADDED = /^\+(\d+)\s+added$/i;
    const RE_ADD_BUNDLE_INSTALLS =
      /^Add bundle installs\s+(\d+)\s+plugins?(;\s*the ones you already have stay as they are)?\.?$/i;
    const RE_ADDED_SERVER_FAILED = /^Added\s+([^\r\n]{1,120}),\s*but it failed to start\.?$/i;
    const RE_ADDED_WITH_UPDATE_IN = /^Added with update in\s+([^\r\n]{1,160})$/i;
    const RE_ALL_PLUGINS_BLOCKED_REASON = /^All plugins in this bundle are blocked by organization policy:\s*(.+)$/i;
    const RE_ALLOW_FOR_DURATION = /^Allow for\s+(\d+)\s+(minutes?|hours?)$/i;
    const RE_ALSO_SAVED_IN = /^Also saved in\s+([^\r\n]{1,120})$/;
    const RE_ALWAYS_NOT_OFFERED_APP =
      /^Always isn['’]t offered for\s+([^\r\n]{1,120}):\s*it runs as a standalone executable without an app bundle\.?$/i;
    const RE_MCP_URL_ALREADY_CONFIGURED = /^An MCP server with this URL is already configured:\s*([^\r\n]{1,120}?)\.?$/i;
    const RE_AUTO_CREATE_DUAL_WS =
      /^Automatically create new\s+([^\r\n]{1,60})\s+and\s+([^\r\n]{1,60})\s+workspaces when the conversation starts(?:,\s*and reuse\s+([^\r\n]{1,120}))?\.?$/i;
    const RE_AUTO_CREATE_SINGLE_WS =
      /^Automatically create a new\s+([^\r\n]{1,60})\s+workspace when the conversation starts(?:,\s*and reuse\s+([^\r\n]{1,120}))?\.?$/i;
    const RE_ALWAYS_ALLOW_PATTERN = /^Always allow '([^\r\n]{1,120})'$/;
    const RE_BRING_FROM_CODING_APPS =
      /^Bring rules, skills, MCP servers, and recent local chats from other coding apps into\s+([^\r\n]{1,60}?)\.?$/i;
    const RE_RATE_PER_1M_TOKENS = /^(Input|Output|Cache):\s*([^\r\n]{1,32})\s*\/\s*1M tokens$/i;
    const RE_CONFIG_REMOTE_ENVIRONMENTS =
      /^Configure remote control, network secrets, environment variables, and runtime settings for your local and\s+([^\r\n]{1,40})\s+environments\.?$/i;
    const RE_CONFIRM_ACTION_IN = /^Confirm action in\s+([^\r\n]{1,100})$/;
    const RE_CONNECTED_AGO = /^Connected\s+(\d+)\s+(mins?|hrs?)\s+ago$/i;
    const RE_CONVERSATION_TITLE = /^Conversation:\s*([^\r\n]{1,160})$/;
    const RE_COST_SUMMARY = /^Cost summary:\s*(.+)$/;
    const RE_COULDNT_IMPORT_N_SITES = /^Couldn['’]t import cookies for\s+(\d+)\s+sites?\.\s*Try again\.?$/i;
    const RE_COULDNT_IMPORT_SITE_RETRY = /^Couldn['’]t import cookies for\s+([^\r\n]{1,120}?)\.\s*Try again\.?$/i;
    const RE_DELETE_IN_APP = /^Delete in\s+([^\r\n]{1,100})$/;
    const RE_EXPIRES_IN = /^Expires in\s+([^\r\n]{1,40})$/i;
    const RE_FOREGROUND_ACTION_IN = /^Foreground action in\s+([^\r\n]{1,100})$/;
    const RE_HEADER_POS_FIELD = /^Header\s+(\d+)\s+(name|value)$/i;
    const RE_INCLUDE_PLUGIN_BUNDLE = /^Include\s+([^\r\n]{1,120})\s+in bundle$/i;
    const RE_IMPORTED_COOKIES_SITE_EMPTY =
      /^Imported\s+(\d+)\s+cookies?\s+for\s+([^\r\n]+?)\s+from Chrome(?:\s+([^\r\n]+?))?\.\s*No cookies found for\s+([^\r\n]+?)\s+in Chrome\.?$/i;
    const RE_IMPORTED_COOKIES_FAILED_SITES =
      /^Imported\s+(\d+)\s+cookies?\s+for\s+(\d+)\s+sites?;\s*couldn['’]t import\s+([^\r\n]+?)\.?$/i;
    const RE_IMPORTED_COOKIES_RELOADED =
      /^Imported\s+(\d+)\s+cookies?\s+from Chrome(?:\s+([^\r\n]+?))?\s+and reloaded\s+([^\r\n]+?)\.?$/i;
    const RE_IMPORTED_COOKIES_FOR_SITE =
      /^Imported\s+(\d+)\s+cookies?\s+for\s+([^\r\n]+?)\s+from Chrome(?:\s+([^\r\n]+?))?\.?$/i;
    const RE_IMPORTED_COOKIES_FROM_CHROME =
      /^Imported\s+(\d+)\s+cookies?\s+from Chrome(?:\s+([^\r\n]+?))?\.?$/i;
    const RE_IMPORTED_COOKIES_ONLY = /^Imported\s+(\d+)\s+cookies?\.?$/i;
    const RE_MAX_ATTACHMENTS_REACHED = /^Maximum\s+(\d+)\s+attachments?\s+reached$/i;
    const RE_NEW_VERSION = /^New version\s+([^\r\n]{1,40})$/;
    const RE_OPEN_AUTOMATION_DETAILS = /^Open\s+([^\r\n]{1,120})\s+automation details$/;
    const RE_PURCHASE_IN_APP = /^Purchase in\s+([^\r\n]{1,100})$/;
    const RE_REMOTE_ACTIVE_COUNT = /^Remote active\s*\((\d+)\)$/;
    const RE_REMAINING_PLUGINS_BLOCKED_REASON =
      /^Remaining plugins in this bundle are blocked by organization policy:\s*(.+)$/i;
    const RE_REMOVE_HEADER_POS = /^Remove header\s+(\d+)$/i;
    const RE_REMOVED_WITH_UPDATE_IN = /^Removed with update in\s+([^\r\n]{1,160})$/i;
    const RE_RESUME_ENV_LOAD = /^(Resuming|Resume) environment to load\s+([^\r\n]{1,120})$/;
    const RE_RETRY_LOADING_ITEM = /^Retry loading\s+([^\r\n]{1,120})$/;
    const RE_RETRY_UPDATING_NAME = /^Retry updating\s+([^\r\n]{1,120})$/;
    const RE_REVIEW_SETUP_FOR = /^Review setup for\s+([^\r\n]{1,120})$/;
    const RE_SEARCH_DOMAIN_FOR = /^(Searching|Searched)\s+([^\s"]+)\s+for\s+"(.+)"$/;
    const RE_SEND_IN_APP = /^Send in\s+([^\r\n]{1,100})$/;
    const RE_SHARE_IN_APP = /^Share in\s+([^\r\n]{1,100})$/;
    const RE_SIGN_IN_TO_APP = /^Sign in to\s+([^.\r\n]{1,60})$/;
    const RE_SETUP_REQ_UPDATING_PLUGINS = /^Setup required to finish updating\s+(\d+)\s+plugins?$/i;
    const RE_SETUP_REQ_UPDATING_NAME = /^Setup required to finish updating\s+([^\r\n]{1,120})$/;
    const RE_COST_SECTION_HEADER = /^(Turn|Subagent|Grand Total|Cumulative Total)\s*\((\$[\d.,]+)\)$/;
    const RE_COST_INLINE_SUMMARY = /^(Turn|Tot):\s*([0-9.,]+[kMB]?\/[0-9.,]+[kMB]?)(?:\s+(\$[\d.,]+))?$/;
    const RE_UNABLE_LOAD_IMAGE = /^Unable to load image:\s*(.+)$/;
    const RE_UNPAIR_DEVICE_ID = /^Unpair\s+([^\r\n]{1,120})\s*\(([^)\r\n]{1,64})\)$/;
    const RE_UPDATE_ALL_PLUGINS = /^Update all\s+(\d+)\s+plugins?$/i;
    const RE_UPDATED_OF_FAILED = /^Updated\s+(\d+)\s+of\s+(\d+),\s*(\d+)\s+failed:\s*(.+)$/i;
    const RE_UPDATED_PLUGINS_PARKED = /^Updated\s+(\d+)\s+plugins?;\s*(\d+)\s+paused to review changes$/i;
    const RE_UPDATED_N_PLUGINS = /^Updated\s+(\d+)\s+plugins?$/i;
    const RE_UPDATED_SITES_NO_COOKIES =
      /^Updated\s+(\d+)\s+sites?\.\s*No cookies found for\s+([^\r\n]+?)\s+in Chrome\.?$/i;
    const RE_UPDATED_SITES_FAILED = /^Updated\s+(\d+)\s+sites?;\s*couldn['’]t import\s+([^\r\n]+?)\.?$/i;
    const RE_UPDATED_N_SITES = /^Updated\s+(\d+)\s+sites?\.?$/i;
    const RE_UPDATED_NAME_PAUSED = /^Updated\s+([^\r\n]{1,120});\s*paused to review changes$/i;
    const RE_UPDATED_NAME_TO_VER = /^Updated\s+([^\r\n]{1,120})\s+to\s+([^\r\n]{1,40})$/;
    const RE_UPDATED_IN_BUNDLE = /^Updated in\s+([^\r\n]{1,160})$/i;
    const RE_UPDATED_WITH_BUNDLE = /^Updated with\s+([^\r\n]{1,160})$/i;
    const RE_USING_COMP_APPS_THINKING = /^Using computer\s*·\s*([^\r\n·]+?)\s*·\s*Thinking(?:\s*\((\d+)s\))?(?:…|\.\.\.)$/;
    const RE_USING_COMP_THINKING_SEC = /^Using computer\s*·\s*Thinking\s*\((\d+)s\)(?:…|\.\.\.)$/;
    const RE_USING_COMP_APPS_INTENT = /^Using computer\s*·\s*([^\r\n·]+?)\s*·\s*(.+)$/;
    const RE_USING_COMP_TAIL = /^Using computer\s*·\s*(.+)$/;
    const RE_USING_COMP_SEC = /^Using computer\s*\((\d+)s\)$/;
    const RE_VOICE_PROXY_BLOCKED =
      /^Your network['’]s proxy blocked voice dictation\.\s*Ask your admin to allow connections to\s+([^\r\n]{1,120}?)\.?$/i;
    const RE_VOICE_NET_HTTP2_TLS =
      /^Your network blocked voice dictation\.\s*Ask your admin to allow HTTP\/2 to\s+([^\r\n]{1,120}?)\s+and exempt it from TLS inspection\.?$/i;
    const RE_VOICE_NET_HTTP2 =
      /^Your network blocked voice dictation\.\s*Ask your admin to allow HTTP\/2 to\s+([^\r\n]{1,120}?)\.?$/i;
    const RE_VOICE_NET_TLS =
      /^Your network blocked voice dictation\.\s*Ask your admin to exempt\s+([^\r\n]{1,120}?)\s+from TLS inspection\.?$/i;
    const RE_ZOOM_RESET_FIT = /^Zoom\s+([\d.]+%),\s*reset to fit$/i;
    const RE_BROWSER_BLOCKED_BY_CU =
      /^([^\r\n]{1,80})\s+can['’]t be controlled by Computer Use\.\s*(Browser Use is disabled by your organization['’]s administrator|Set up Browser Use in Browser Settings to handle web pages|Browser Use isn['’]t available to handle web pages right now)\.?$/i;
    const RE_DEVICE_CONNECTED_COMPUTER = /^([^\r\n]{1,120})\s+connected to this computer\.$/;
    const RE_CLIENT_CONNECTED_STATE = /^([^\r\n·]{1,64})\s*·\s*(Connected just now|Connected\s+(\d+)\s+(mins?|hrs?)\s+ago)$/i;
    const RE_SCOPED_IN_BUNDLES = /^In\s+([^\r\n]{1,160})$/;
    const RE_SCOPED_ADDS_REMOVES = /^Adds\s+([^\r\n·]{1,160})\s*·\s*Removes\s+([^\r\n]{1,160})$/;
    const RE_SCOPED_ADDS_ONLY = /^Adds\s+([^\r\n]{1,160})$/;
    const RE_SCOPED_REMOVES_ONLY = /^Removes\s+([^\r\n]{1,160})$/;
    const RE_SCOPED_PLUGIN_UPDATE = /^(Update|Updating)\s+(?!all\b)([^\r\n]{1,120})$/;
    const RE_SCOPED_ENABLE_NAME = /^Enable\s+([^\r\n]{1,120})$/;
    const RE_SCOPED_DISMISS_APP = /^Dismiss\s+([^\r\n]{1,100})$/;
    const RE_SCOPED_APP_LIVE_STATE = /^([^\r\n]{1,100}),\s*(live|completed)$/;
    const RE_SCOPED_SIGNED_BY = /^Signed by\s+([^\r\n]{1,160})$/;
    const RE_SCOPED_REMOVE_ITEM = /^Remove\s+([^\r\n]{1,120})$/;
    const RE_SCOPED_NAME_ENABLED = /^([^\r\n]{1,120})\s+enabled$/;
    const RE_SCOPED_MEDIA_TIME_OF = /^([\d:]+)\s+of\s+([\d:]+)$/;
    const RE_SCOPED_LIVE_STATUS =
      /^([^\r\n]{1,120}?)\s+(settings loaded|failed to load|loaded|stopped|paused|closed)$/;
    const RE_SCOPED_LOADING_LABEL = /^Loading\s+([^\r\n]{1,120})$/;
    const RE_SCOPED_MACHINE_SETTING = /^([^\r\n]{1,100})\s+setting$/;
    const RE_SCOPED_MACHINE_PERMS = /^([^\r\n]{1,100})\s+Permissions$/;
    const RE_N_RUNNING = /^(\d+)\s+running$/i;
    const RE_N_SELECTED = /^(\d+)\s+selected$/i;
    const RE_N_MINUTES = /^(\d+)\s+minutes?$/i;
    const RE_N_HOURS = /^(\d+)\s+hours?$/i;
    const RE_MULTI_DURATION_PAIR = /^(\d+)\s+(days?|hours?|minutes?),\s*(\d+)\s+(hours?|minutes?|seconds?)$/i;
    const RE_N_COMMENTS_ON_TITLE = /^(\d+)\s+comments?\s+on\s+([^\r\n]+?)(?:\.\s*(Open))?$/;
    const RE_PLUGINS_SYNCED = /^(\d+)\s+plugins?\s*·\s*Synced\s+([^\r\n]{1,64})$/i;
    const RE_PLUGINS_MAINTAINED = /^(\d+)\s+plugins?\s*·\s*Maintained by\s+([^\r\n]{1,120})$/i;
    const RE_STATUS_MAINTAINED = /^([^\r\n·]{1,80})\s*·\s*Maintained by\s+([^\r\n]{1,120})$/;
    const RE_MKT_NOT_SYNCED_YET =
      /^([^\r\n]{1,120})\s+has not synced yet\.\s*Its plugins show up here once it has\.?$/i;
    const RE_MACHINE_PERMS_UNAVAIL = /^([^\r\n]{1,100})\s+permissions are unavailable$/;
    const RE_AGENT_NOTE_UNVERIFIED = /^Agent note \(unverified\):\s*(.+)$/;
    const RE_ALLOWED_HOST_EXACT_DNS =
      /^Allowed host "([^\r\n]{1,160})" must be an exact DNS hostname \(for example, api\.example\.com\)\.?$/i;
    const RE_MEDIA_ALT_PREFIX = /^(Audio|Video|Image):\s*"([^\r\n]+)"$/;
    const RE_AUTHORIZE_IN_APP = /^Authorize in\s+([^.\r\n]{1,80})$/;
    const RE_AVAIL_CLOUD_CONV_AS = /^Available to your cloud conversations as\s+([^\r\n]{1,120})$/;
    const RE_BILLING_NOT_ENABLED_ORG =
      /^Billing is not enabled for your organization\.\s*Please ask your administrator to review billing in the Gemini Admin Console at\s+([^\r\n]{1,200}?)\.?$/i;
    const RE_CHANGE_PERMS_ON_MACHINE = /^Change permissions on\s+([^\r\n]{1,100})$/;
    const RE_IMPORT_CATEGORY_COUNT =
      /^(Chat sessions|Commands|MCP servers|Plugins|Prompts|Rules|Skills|Subagents|Tools & setup)\s*\(([\d,]+)\)$/;
    const IMPORT_CATEGORY_MAP = {
      'Chat sessions': '聊天会话',
      Commands: '命令',
      'MCP servers': 'MCP 服务器',
      Plugins: '插件',
      Prompts: '提示词',
      Rules: '规则',
      Skills: '技能',
      Subagents: '子智能体',
      'Tools & setup': '工具与配置'
    };
    const RE_CHOOSE_BRING_FROM_APP =
      /^Choose what to bring over from\s+([^\r\n]{1,80}?)\.\s*Your existing setup won['’]t be affected\.?$/i;
    const RE_CLICK_LOAD_FROM_HOST = /^Click to load(?:\s+(audio|video))?\s+from\s+([^\r\n]{1,160})$/i;
    const RE_COMMENT_ON_TITLE = /^Comment on\s+([^\r\n]+?)(?:\.\s*(Open))?$/;
    const RE_COULD_NOT_ADD_MKT = /^Could not add marketplace:\s*(.+)$/;
    const RE_DETECTED_SETUP_FOR_PRODUCT = /^Detected setup that can be added to\s+([^\r\n]{1,80})$/;
    const RE_DISPLAY_LANG_AUTO_SET =
      /^Display language was automatically set to\s+([^\r\n]{1,80}?)\s+based on your system settings\.?$/i;
    const RE_ENVIRONMENT_ID = /^Environment:\s*([^\r\n]{1,120})$/;
    const RE_IMPORT_FROM_APP = /^Import from\s+([^\r\n]{1,80})$/;
    const RE_IMPORTED_N_ITEMS_SHORT = /^Imported\s+(\d+)\s+items?\.?$/i;
    const RE_LOADED_MEDIA_FROM_HOST = /^Loaded\s+(image|video|audio)\s+from\s+([^\r\n]{1,160})$/i;
    const RE_LOADING_MACHINE_PERMS = /^Loading\s+([^\r\n]{1,100})\s+permissions(?:…|\.\.\.)$/;
    const RE_MARKETPLACE_LABEL = /^Marketplace:\s*([^\r\n]{1,120})$/;
    const RE_MODELS_WITHIN_GROUP = /^Models within this group:\s*(.+)$/;
    const RE_NEW_SURFACE_WORKSPACE = /^New\s+(Cloud|Remote)\s+Workspace$/;
    const RE_OPEN_TERMINAL_HYPERLINK =
      /^Open\s+([^\r\n]+?)\?\n\nTerminal hyperlinks can point to a different address than the displayed text\.?$/;
    const RE_PERM_DELETE_ONLY = /^Permanently delete\s+([^\r\n]{1,160}?)\.?$/;
    const RE_PLAYBACK_SPEED = /^Playback speed\s+([^\r\n]{1,24})$/i;
    const RE_POINT_AT_FILE_HTTPS =
      /^Point at a\s+([^\r\n]{1,80})\s+on any HTTPS server, or at a git remote that contains one\.?$/i;
    const RE_RUN_OF_AUTOMATION_FAILED = /^Run of "([^\r\n]{1,160})" failed\.?$/;
    const RE_SELECT_WORKSPACE_CUR = /^Select workspace,\s*current:\s*([^\r\n]+?)(?:\s*\(([^)\r\n]+)\))?$/;
    const RE_STOP_ALL_N_ITEMS = /^Stop all\s+(\d+)\s+items?$/i;
    const RE_SUBAGENT_COLON = /^Subagent:\s*([^\r\n]{1,160})$/;
    const RE_SYNCED_TIME = /^Synced\s+([^\r\n]{1,64})$/;
    const RE_MANAGED_BY_AUTOMATION =
      /^This\s+(workspace|project)\s+is managed by the\s+([^\r\n]{1,160})\s+automation and can only be deleted by deleting that automation\.?$/i;
    const RE_UP_TO_MAX_CHARS_LANG =
      /^Up to\s+(\d+)\s+characters\s*\(for example, Dutch \(Nederlands\) or concise Formal Japanese\)\.?$/i;
    const RE_VIEW_N_COMMENTS = /^View\s+(all\s+)?(\d+)\s+comments?$/i;
    const RE_WILDCARD_HOST_UNSUPPORTED =
      /^Wildcard host "([^\r\n]{1,160})" is not supported\.\s*Enter exact DNS hostnames \(for example, api\.example\.com\)\.?$/i;
    const RE_YOUR_DAILY_LIMIT_REFRESH = /^Your daily limit refreshes in\s+([^\r\n]{1,80}?)\.?$/i;
    const RE_HIT_WEEKLY_NO_5H =
      /^You have hit your weekly limit,\s*the 5-hour limit does not currently apply\.\s*Your weekly limit will fully refresh in\s+([^\r\n]{1,80}?)\.?$/i;
    const RE_HIT_5H_NO_WEEKLY =
      /^You have hit your 5-hour limit,\s*so the weekly limit does not currently apply\.\s*Your 5-hour limit will refresh in\s+([^\r\n]{1,80}?)\.?$/i;
    const RE_HIT_LIMIT_CREDITS =
      /^You have hit your\s+(weekly|5-hour)\s+limit,\s*it\s+(?:will\s+)?refresh(?:es)?\s+in\s+([^\r\n]{1,80}?)\.\s*If on a supported paid plan,\s*you can use AI credits in the interim(\s+or upgrade to a higher tier)?\.?$/i;
    const RE_HIT_LIMIT_PAYG =
      /^You have hit your\s+(weekly|5-hour)\s+limit,\s*it\s+(?:will\s+)?refresh(?:es)?\s+in\s+([^\r\n]{1,80}?)\.\s*Contact your administrator for pay-as-you-go overages\.?$/i;
    const RE_SUFFIX_ARCHIVED = / \(archived\)$/i;
    const RE_PERM_DELETE = /^Permanently delete\s+(.*)\s+including\s+(\d+)\s+active\s+conversations\.?$/i;
    const RE_WORKED_FOR_UPDATES = /^Worked for\s+([<0-9smhd\s]+?)\s*·\s*(\d+)\s+updates?$/i;
    const RE_WORKED_FOR = /^Worked for\s+([<0-9smhd]+(?:\s+\d+[smhd])*)$/i;
    const RE_THOUGHT_FOR = /^Thought for\s+([<0-9smhd]+(?:\s+\d+[smhd])*)$/i;
    const RE_THINKING_FOR = /^Thinking for\s+([<0-9smhd]+(?:\s+\d+[smhd])*)(…|\.\.\.)?$/i;
    const RE_RUNNING_FOR = /^Running\s+for\s+([<0-9smhd]+(?:\s+\d+[smhd])*)$/i;
    const RE_EPHEMERAL_SUMMARY =
      /^(Explored(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?|Ran\s+(?:\d+\s+)?commands?|Edited(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?)(?:,\s*(explored(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?|ran\s+(?:\d+\s+)?commands?|edited(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?))*$/i;
    const EPHEMERAL_CLAUSE_MAP = {
      explored: '已探索',
      'explored file': '已探索文件',
      'explored files': '已探索文件',
      'explored artifact': '已探索交付工件',
      'explored artifacts': '已探索交付工件',
      'explored file and artifact': '已探索文件与交付工件',
      'explored files and artifact': '已探索文件与交付工件',
      'explored file and artifacts': '已探索文件与交付工件',
      'explored files and artifacts': '已探索文件与交付工件',
      'ran command': '已运行命令',
      'ran commands': '已运行命令',
      edited: '已编辑',
      'edited file': '已编辑文件',
      'edited files': '已编辑文件',
      'edited artifact': '已编辑交付工件',
      'edited artifacts': '已编辑交付工件',
      'edited file and artifact': '已编辑文件与交付工件',
      'edited files and artifact': '已编辑文件与交付工件',
      'edited file and artifacts': '已编辑文件与交付工件',
      'edited files and artifacts': '已编辑文件与交付工件'
    };
    const RE_EPHEMERAL_DUAL_OR_COUNT_CLAUSE =
      /^(explored|edited|ran)\s+(?:(\d+)\s+)?(files?|artifacts?|commands?)(?:\s+and\s+(?:(\d+)\s+)?(files?|artifacts?|commands?))?$/i;
    function formatEphemeralObjectZh(count, noun) {
      const lowNoun = noun.toLowerCase();
      if (count) {
        const countedMap = {
          file: '个文件',
          files: '个文件',
          artifact: '个交付工件',
          artifacts: '个交付工件',
          command: '条命令',
          commands: '条命令'
        };
        return count + ' ' + (countedMap[lowNoun] || noun);
      }
      const bareMap = {
        file: '文件',
        files: '文件',
        artifact: '交付工件',
        artifacts: '交付工件',
        command: '命令',
        commands: '命令'
      };
      return bareMap[lowNoun] || noun;
    }
    function translateEphemeralClause(clause) {
      const low = clause.trim().toLowerCase();
      if (EPHEMERAL_CLAUSE_MAP[low]) return EPHEMERAL_CLAUSE_MAP[low];
      const mCount = low.match(RE_EPHEMERAL_DUAL_OR_COUNT_CLAUSE);
      if (mCount) {
        const vMap = { explored: '已探索', edited: '已编辑', ran: '已运行' };
        const verb = vMap[mCount[1]] || mCount[1];
        const firstObj = formatEphemeralObjectZh(mCount[2], mCount[3]);
        const head = mCount[2] ? verb + ' ' + firstObj : verb + firstObj;
        if (!mCount[5]) {
          return head;
        }
        const secondObj = formatEphemeralObjectZh(mCount[4], mCount[5]);
        return head + (mCount[4] ? '和 ' : '与') + secondObj;
      }
      return clause.trim();
    }
    const RE_EPHEMERAL_ACTIVE = /^(Editing|Reading|Listing|Searching)\s+(.+)$/;
    const EPHEMERAL_VERB_MAP = {
      Editing: '正在编辑',
      Reading: '正在读取',
      Listing: '正在列出',
      Searching: '正在搜索'
    };
    const EPHEMERAL_NOUN_MAP = {
      file: '文件',
      files: '文件',
      artifact: '交付工件',
      artifacts: '交付工件',
      'file and artifact': '文件与交付工件',
      'files and artifact': '文件与交付工件',
      'file and artifacts': '文件与交付工件',
      'files and artifacts': '文件与交付工件'
    };
    const RE_EPHEMERAL_PATH_OR_CODE = /[\/\\_`"'~*@#<>[\]{}=+$]|\.\w|\.\*/;
    const RE_EPHEMERAL_SINGLE_IDENT = /^(?:[A-Z0-9_]{2,}|[a-z]+[A-Z][a-zA-Z0-9]*|[a-z0-9]+[-_][a-z0-9_-]+)$/;
    function isEphemeralCodeOrPathTarget(obj) {
      if (!obj) return false;
      if (RE_EPHEMERAL_PATH_OR_CODE.test(obj)) return true;
      if (!/\s/.test(obj) && RE_EPHEMERAL_SINGLE_IDENT.test(obj)) return true;
      return false;
    }
    function translateEphemeralActive(trimmed, contextEl) {
      if (isInHeaderOrBreadcrumb(contextEl)) return null;
      const mActive = trimmed.match(RE_EPHEMERAL_ACTIVE);
      if (!mActive) return null;
      const obj = mActive[2].trim();
      const noun = EPHEMERAL_NOUN_MAP[obj.toLowerCase()];
      if (noun) return EPHEMERAL_VERB_MAP[mActive[1]] + noun;
      if (isEphemeralCodeOrPathTarget(obj)) {
        return EPHEMERAL_VERB_MAP[mActive[1]] + ' ' + obj;
      }
      return null;
    }
    const RE_RUNNING_CMD = /^Running\s+(?!commands?\b|processes\b|for\b|\(Dev\b)(.+)$/;
    const RE_DELETED_RECORDINGS = /^Deleted\s+(\d+)\s+recordings?\s*\(([\d.]+\s*MB)\)$/i;
    const RE_DELETE_RECORDINGS_CONFIRM =
      /^This deletes\s+(\d+)\s+call recordings?\s*\(([\d.]+\s*MB)\)\s+from your machine\.\s*You can't undo this\.$/i;
    const RE_USED_LIMIT = /^You have used (some|all|most) of your (weekly|5-hour|five-hour|daily) limit,?\s*it will fully refresh in (.*)\.?$/i;
    const RE_NOT_USED_LIMIT = /^You have not used any of your (weekly|5-hour|five-hour|daily) limit\.?$/i;
    const RE_QUOTA_RESET_SWITCH =
      /^Your quota for (.+?) will reset on (.+?)\.\s*Switch to another available model to continue\.?$/i;
    const RE_QUOTA_REACHED_SWITCH =
      /^Your quota for (.+?) has been reached\.\s*Switch to another available model to continue\.?$/i;
    const RE_QUOTA_NEED_CREDITS =
      /^You need (?:at least (\d+)|more) AI Credits to send messages\.\s*To continue using (.+?) now, purchase more AI Credits\.?\s*/i;
    const RE_QUOTA_BASELINE_REFRESH =
      /^Your plan['’]s baseline quota will refresh on (.+?)\.(?=\s|$)\s*/i;
    const RE_QUOTA_ENABLE_OVERAGES =
      /^To continue using (.+?) now, enable AI Credit overages\.(?=\s|$)\s*/i;
    const RE_QUOTA_UPGRADE_PLAN =
      /^You can upgrade to a (higher )?Google AI (Ultra|Pro) plan to receive (higher|the highest) rate limits\.?$/i;

    function formatQuotaModelZh(rawModel) {
      const m = String(rawModel || '').trim();
      return !m || /^this model$/i.test(m) ? '该模型' : m;
    }

    function formatQuotaUpgradeZh(mUp) {
      const higherPrefix = mUp[1] ? '更高的 ' : ' ';
      const limitDesc = mUp[3].toLowerCase() === 'the highest' ? '最高速率配额' : '更高的配额速率限制';
      return '您可以升级到' + higherPrefix + 'Google AI ' + mUp[2] + ' 方案以获得' + limitDesc + '。';
    }

    function translateQuotaExhaustedZh(trimmed) {
      if (
        !trimmed ||
        (!trimmed.includes('quota') && !trimmed.includes('AI Credit') && !trimmed.includes('Google AI '))
      ) {
        return null;
      }
      const mUpStandalone = trimmed.match(RE_QUOTA_UPGRADE_PLAN);
      if (mUpStandalone) {
        return formatQuotaUpgradeZh(mUpStandalone);
      }
      const mReset = trimmed.match(RE_QUOTA_RESET_SWITCH);
      if (mReset) {
        const mod = formatQuotaModelZh(mReset[1]);
        return (mod === '该模型' ? '该模型' : mod + ' ') + '的配额将于 ' + mReset[2].trim() + ' 重置。请切换至其他可用模型继续。';
      }
      const mReached = trimmed.match(RE_QUOTA_REACHED_SWITCH);
      if (mReached) {
        const mod = formatQuotaModelZh(mReached[1]);
        return (mod === '该模型' ? '该模型' : mod + ' ') + '的配额已用尽。请切换至其他可用模型继续。';
      }

      let rest = trimmed;
      const parts = [];

      const mCredits = rest.match(RE_QUOTA_NEED_CREDITS);
      if (mCredits) {
        const needPart = mCredits[1] ? '至少 ' + mCredits[1] + ' ' : '更多 ';
        const mod = formatQuotaModelZh(mCredits[2]);
        parts.push(
          '发送消息需要' + needPart + 'AI 点数。如需立即继续使用' + (mod === '该模型' ? '该模型' : ' ' + mod) + '，请购买更多 AI 点数。'
        );
        rest = rest.slice(mCredits[0].length);
      }

      const mRefresh = rest.match(RE_QUOTA_BASELINE_REFRESH);
      if (mRefresh) {
        parts.push('当前方案的基础配额将于 ' + mRefresh[1].trim() + ' 刷新。');
        rest = rest.slice(mRefresh[0].length);
      }

      const mOver = rest.match(RE_QUOTA_ENABLE_OVERAGES);
      if (mOver) {
        const mod = formatQuotaModelZh(mOver[1]);
        parts.push('如需立即继续使用' + (mod === '该模型' ? '该模型' : ' ' + mod) + '，请开启 AI 点数超额抵扣。');
        rest = rest.slice(mOver[0].length);
      }

      if (parts.length === 0) return null;

      rest = rest.trim();
      if (rest) {
        const exactRest = lookupRawDict(rest) ?? (rest.endsWith('.') ? lookupRawDict(rest.slice(0, -1)) : undefined);
        if (typeof exactRest === 'string') {
          parts.push(exactRest.endsWith('。') ? exactRest : exactRest + '。');
        } else {
          const mUp = rest.match(RE_QUOTA_UPGRADE_PLAN);
          if (mUp) {
            parts.push(formatQuotaUpgradeZh(mUp));
          } else {
            parts.push(rest);
          }
        }
      }
      return parts.join('');
    }
    const RE_SWARM_FROM = /^From\s+(@?[a-zA-Z0-9][a-zA-Z0-9._-]{0,31})$/;
    const RE_SWARM_TO = /^To\s+(@?[a-zA-Z0-9][a-zA-Z0-9._-]{0,31})$/;
    const RE_SWARM_OF_TASKS_DONE = /^(\d+)\s+of\s+(\d+)\s+tasks?\s+done$/i;
    const RE_SWARM_OF_DONE = /^(\d+)\s+of\s+(\d+)\s+done$/i;
    const RE_SWARM_THREADS_OPEN = /^(\d+)\s+threads?\s+open$/i;
    const RE_SWARM_WAITING_ON = /^Waiting on\s+(@[a-zA-Z0-9][a-zA-Z0-9._-]{0,31})$/i;
    const RE_SWARM_WORKING_FOR = /^Working for\s+(@[a-zA-Z0-9][a-zA-Z0-9._-]{0,31})$/i;
    const RE_SWARM_UP_NEXT = /^Up next\s*·\s*(.+)$/i;
    const RE_SWARM_EXPORTING_PCT = /^Exporting\s+(\d+(?:\.\d+)?)%$/i;
    const RE_SWARM_RENDERING_FILE = /^Rendering\s+([^\r\n/\\]+\.[a-z0-9]{1,10})(?:…|\.\.\.)$/i;
    const RE_SWARM_DOWNLOAD_FILE = /^Download\s+([^\r\n/\\]+\.[a-z0-9]{1,10})$/i;
    const RE_SWARM_SHOW_EARLIER_POSTS = /^Show\s+(\d+)\s+earlier\s+posts?\s*\((\d+)\s+older\)$/i;
    const RE_SWARM_LOADING_EARLIER_POSTS = /^Loading earlier posts(?:…|\.\.\.)\s*\((\d+)\s+older\)$/i;
    const RE_SWARM_OPEN_HANDLE = /^Open\s+(@[a-zA-Z0-9][a-zA-Z0-9._-]{0,31})$/i;
    const RE_SWARM_GOTO_SEQ = /^Go to #(\d+) on the Board$/i;
    const RE_SUFFIX_DEFAULT = / \(default\)$/i;
    const RE_SUFFIX_EXPERIMENTAL = / \(experimental\)$/i;
    const RE_ARIA_BRANCH = /^Branch, current:\s*(.*)$/i;
    const RE_ARIA_PROJECT = /^Select project(?:, current)?:\s*(.*)$/i;
    const RE_ARIA_LOCATION = /^(?:Where the agent runs, current|Select location(?:, current)?):\s*(.*)$/i;
    const RE_ARIA_VERSION = /^Version\s+([\d.]+(?:\s*·\s*\S+)?)$/i;
    const RE_ARIA_MODEL = /^(?:Select model|Model(?:\s+selector)?)(?:,\s*current)?:\s*(.*)$/i;
    const RE_ARIA_PERM_SEL =
      /^(?:(?:Permission mode|Agent permissions preset)\s+selector(?:,\s*current)?|(?:Permission mode|Agent permissions preset),\s*current):\s*(.*)$/i;
    const RE_ARIA_PERM_FIXED = /^(?:Permission mode|Agent permissions preset):\s*([^,(]+?)(?:\s*(?:,\s*(.+?)|\(([^)]+)\)))?$/i;
    const RE_ARIA_TURN = /^(?:Conversation turn\s+(\d+)\s+by\s+(User|Agent|Assistant)|Turn\s+(\d+)\s+of\s+(\d+))$/i;
    const RE_ARIA_LOAD_OLDER = /^(?:Load\s+(\d+)\s+older\s+turns?.*|Load older messages,\s*showing\s+(\d+)\s+of\s+(\d+))$/i;
    const RE_YOUR_PLAN = /^Your Plan:\s*([^\r\n]{1,80})$/i;
    const RE_AVAILABLE_AI_CREDITS = /^Available AI Credits:\s*([^\r\n]{1,40})$/i;
    const RE_EXITED_CODE_ONLY = /^Exited with code\s+(-?\d+)(\.)?$/i;
    const RE_SUMMARY_EXITED_CODE = /^([^\r\n]{1,220}?)\s*·\s*Exited with code\s+(-?\d+)$/;
    const RE_STARTED_SIDE_QUOTE = /^Started\s+(from|during)\s+[“"](.+)[”"]$/;

    function formatCompactDurationZh(str) {
      const s = String(str || '').trim();
      if (s === '<1m' || s === '< 1m') return '不到 1 分钟';
      return s
        .replace(/(\d+)\s*d\b/gi, '$1 天')
        .replace(/(\d+)\s*h\b/gi, '$1 小时')
        .replace(/(\d+)\s*m\b/gi, '$1 分钟')
        .replace(/(\d+)\s*s\b/gi, '$1 秒')
        .replace(/\s+/g, ' ')
        .trim();
    }

    function formatExpiryDurationZh(str) {
      const s = String(str || '').trim();
      if (!s) return s;
      if (/^\d+:\d{2}(?::\d{2})?$/.test(s)) return s;
      return formatCompactDurationZh(
        s
          .replace(/(\d+)\s*days?\b/gi, '$1d')
          .replace(/(\d+)\s*(?:hours?|hrs?)\b/gi, '$1h')
          .replace(/(\d+)\s*(?:minutes?|mins?)\b/gi, '$1m')
          .replace(/(\d+)\s*(?:seconds?|secs?)\b/gi, '$1s')
      );
    }

    function formatLongDurationZh(str) {
      const s = String(str || '').replace(/\.$/, '').trim();
      if (!s) return s;
      if (/^less than a minute$/i.test(s)) return '不到 1 分钟';
      return s
        .replace(/(\d+)\s*days?/gi, '$1 天')
        .replace(/(\d+)\s*(?:hours?|hrs?)/gi, '$1 小时')
        .replace(/(\d+)\s*(?:minutes?|mins?)/gi, '$1 分钟')
        .replace(/(\d+)\s*(?:seconds?|secs?)/gi, '$1 秒')
        .replace(/,\s*/g, ' ')
        .trim();
    }

    function formatSyncedTimeZh(str) {
      const s = String(str || '').trim();
      if (!s) return s;
      const mRel = s.match(RE_REL_TIME);
      if (mRel) {
        const unit = REL_UNIT_MAP[mRel[2].toLowerCase()] || mRel[2];
        return mRel[1] + ' ' + unit + '前';
      }
      return lookupRawDict(s) || s;
    }

    function formatUpdatedAtZh(datePart, timePart) {
      if (!datePart) return '更新于 ' + timePart.trim();
      const mEnDate = datePart.trim().match(/^([A-Za-z]{3})\s+(\d{1,2})$/);
      if (mEnDate) {
        const mNum = MONTH_SHORT_MAP[mEnDate[1].toLowerCase()];
        if (mNum) {
          return '更新于 ' + mNum + '月' + mEnDate[2] + '日 ' + timePart.trim();
        }
      }
      return '更新于 ' + datePart.trim() + ' ' + timePart.trim();
    }

    function isExcludedElement(el, batchSafeSet) {
      if (!el || el.nodeType !== 1) return true;
      if (immutableTextExclCache.get(el) === true) return true;
      if (batchSafeSet && batchSafeSet.has(el)) return false;
      if (el.closest(TEXT_IMMUTABLE_EXCLUDE_SELECTOR)) {
        if (el.isConnected) immutableTextExclCache.set(el, true);
        return true;
      }
      if (el.closest(EXCLUDE_SELECTOR)) {
        return true;
      }
      if (batchSafeSet) batchSafeSet.add(el);
      return false;
    }

    function canTranslateElementAttrs(el, batchSafeSet) {
      if (!el || el.nodeType !== 1) return false;
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        if (immutableContainerExclCache.get(el) === true) return false;
        if (el.closest(CONTAINER_IMMUTABLE_EXCLUDE_SELECTOR)) {
          if (el.isConnected) immutableContainerExclCache.set(el, true);
          return false;
        }
        return FORM_ATTR_EXCLUDE_SELECTOR ? !el.closest(FORM_ATTR_EXCLUDE_SELECTOR) : true;
      }
      return !isExcludedElement(el, batchSafeSet);
    }

    function isInHeaderOrBreadcrumb(el) {
      return !!(el && el.closest && el.closest('header, [data-testid="breadcrumb-segment"]'));
    }

    const BUILTIN_PROJECT_HEADER_LABELS = new Set(['Standalone', 'Archived']);
    const BUILTIN_BREADCRUMB_LABELS = new Set(['Standalone', 'Archived', 'New Conversation', 'New conversation']);
    const CONTEXTUAL_SUPPRESS_SELECTOR =
      '[data-testid="project-header"]:not([data-project-icon="archived"]), [data-testid="conversation-group-header"], a[data-testid="breadcrumb-segment"][href*="project="], span[data-testid="breadcrumb-segment"], [data-testid="rewind-request-step"]';
    const CONTEXTUAL_EXACT_KEYS = new Set([
      'Plan', 'Pin', 'Unpin', 'Default', 'View', 'Type', 'Actions', 'Machine', 'Blocked',
      'when working', 'in this project', 'in this workspace', 'Manage', 'Agents', 'People',
      'Finish signing in to', 'in your browser.', 'in your browser', '% used', 'of', 'Free',
      'available', 'This will restore your', 'back to 100% using your', 'soonest-expiring banked reset',
      'banked reset', 'You have', 'Add', 'to use Gemini models at API pricing for chats on this computer.',
      'Trust', 'Untrust', 'Trusted', 'Approve', 'Action', 'App', 'Window', 'Element', 'To', 'Site',
      'Verified', 'A personal skill named', 'already exists. Replace it with the selected folder?',
      'Replace', 'Queued', 'Accurate', 'Skip', 'Configure', 'Global', 'Key', 'Value', 'Scope',
      'Repo', 'Status', 'Name', 'Tomorrow', 'Rewind to before', 'Rewind', 'Thinking', 'Update',
      'Before', 'After', 'Admin', 'Member', 'Accept', 'Decline', 'Review', 'comment', 's',
      'Yes', 'Apps', 'Table', 'Reorder', 'Details', 'Arguments', 'Runs', 'Sources',
      'Continue', 'Automatic', 'Preferences', 'Agent', 'System', 'Voice', 'Import', 'Language',
      'Dictation', 'Updated', 'Added', 'Removed', 'In', 'Control', 'Send', 'Purchase', 'File',
      'Enable', 'Unpair', 'Zoom', 'Desktop', 'Go to', 'Input:', 'Cache:', 'Output:', 'Thinking:',
      'Generations:', 'Turn', 'Subagent',
      'Command:', 'Devices', 'Memory', 'subagent', 'Enabled', 'Amber', 'Red', 'Subtle',
      'Disconnected', 'Revert', 'Authorize', 'Deprecated', 'Experimental', 'Unavailable',
      'Enterprise', 'Policy', 'Synced', 'Remove', 'Permanently delete', 'this workspace',
      'this project', 'Minimal', 'Low', 'Medium', 'High', 'Extra', 'Extra High', 'XHigh', 'Max'
    ]);
    const COST_POPOVER_LABEL_MAP = {
      'Input:': '输入：',
      'Cache:': '缓存：',
      'Output:': '输出：',
      'Thinking:': '思考：',
      'Generations:': '生成次数：',
      Turn: '本轮',
      Subagent: '子智能体'
    };
    const RE_COST_POPOVER_SENTINEL =
      /Pricing is based on public API pricing|费用基于公开 API 定价|Cumulative Total|累计总计|Grand Total|总计|Response \(incl\. tool calls\)|响应（含工具调用）/;

    function resolveContextualDictTranslation(trimmed, contextEl, baseVal, isAttr) {
      if (!contextEl || !contextEl.closest) return baseVal;
      const isTruncatedTooltipMirror =
        Boolean(isAttr) &&
        typeof contextEl.textContent === 'string' &&
        contextEl.textContent.trim() === trimmed;
      const inSuppressScope = Boolean(contextEl.closest(CONTEXTUAL_SUPPRESS_SELECTOR));
      if (inSuppressScope && (!isAttr || isTruncatedTooltipMirror)) {
        if (
          !BUILTIN_PROJECT_HEADER_LABELS.has(trimmed) &&
          contextEl.closest('[data-testid="project-header"]:not([data-project-icon="archived"])')
        ) {
          return null;
        }
        if (contextEl.closest('[data-testid="conversation-group-header"]')) {
          return null;
        }
        if (
          !BUILTIN_BREADCRUMB_LABELS.has(trimmed) &&
          contextEl.closest('a[data-testid="breadcrumb-segment"][href*="project="], span[data-testid="breadcrumb-segment"]')
        ) {
          return null;
        }
      }
      if (baseVal !== undefined && !/\s/.test(trimmed)) {
        if (
          contextEl.closest(
            '[data-testid="branch-pill-trigger"], [data-testid="project-branch-picker"], [data-testid="project-selector-trigger"]'
          )
        ) {
          return null;
        }
      }
      if (!CONTEXTUAL_EXACT_KEYS.has(trimmed)) {
        if (
          baseVal === undefined &&
          trimmed.endsWith(' is minimized') &&
          contextEl.closest('[data-testid="computer-live-state-minimized"]')
        ) {
          const mMin = trimmed.match(RE_WINDOW_MINIMIZED);
          if (mMin) return mMin[1].trim() + ' 已最小化';
        }
        if (baseVal === undefined) {
          if (
            RE_ENV_OFFLINE_OR_UNAVAIL.test(trimmed) &&
            contextEl.closest('[data-testid="customizations-loading-state"], [data-testid="customizations-offline-state"]')
          ) {
            const mEnvState = trimmed.match(RE_ENV_OFFLINE_OR_UNAVAIL);
            if (mEnvState) {
              return mEnvState[1].trim() + (mEnvState[2].toLowerCase() === 'offline' ? ' 已离线。' : ' 不可用。');
            }
          }
          if (trimmed.startsWith('Switch to ') && contextEl.closest('[data-testid="customizations-offline-switch-button"]')) {
            const mSwitchEnv = trimmed.match(RE_SWITCH_TO_ENV);
            if (mSwitchEnv) return '切换到 ' + mSwitchEnv[1].trim();
          }
          if (
            (trimmed.startsWith('In ') || trimmed.startsWith('Adds ') || trimmed.startsWith('Removes ')) &&
            contextEl.closest(
              '[data-testid="plugin-updates-popover"], [data-testid="plugin-updates-row"], [data-testid="plugin-auto-updates-row"]'
            )
          ) {
            const mInBund = trimmed.match(RE_SCOPED_IN_BUNDLES);
            if (mInBund) return '包含于 ' + mInBund[1].trim();
            const mAddsRem = trimmed.match(RE_SCOPED_ADDS_REMOVES);
            if (mAddsRem) return '添加 ' + mAddsRem[1].trim() + ' · 移除 ' + mAddsRem[2].trim();
            const mAddsOnly = trimmed.match(RE_SCOPED_ADDS_ONLY);
            if (mAddsOnly) return '添加 ' + mAddsOnly[1].trim();
            const mRemOnly = trimmed.match(RE_SCOPED_REMOVES_ONLY);
            if (mRemOnly) return '移除 ' + mRemOnly[1].trim();
          }
          if (
            (trimmed.startsWith('Update ') || trimmed.startsWith('Updating ')) &&
            contextEl.closest(
              '[data-testid="plugin-card-update-button"], [data-testid="plugin-detail-update-button"], [data-testid="plugin-updates-row"]'
            )
          ) {
            const mPlugUpd = trimmed.match(RE_SCOPED_PLUGIN_UPDATE);
            if (mPlugUpd) {
              return (mPlugUpd[1] === 'Updating' ? '正在更新“' : '更新“') + mPlugUpd[2].trim() + '”';
            }
          }
          if (
            trimmed.startsWith('Enable ') &&
            contextEl.closest('[data-testid="chat-automation-card"], [data-testid="chat-automation-card-enable"]')
          ) {
            const mEnable = trimmed.match(RE_SCOPED_ENABLE_NAME);
            if (mEnable) return '启用 ' + mEnable[1].trim();
          }
          if (
            (trimmed.startsWith('Dismiss ') || trimmed.endsWith(', live') || trimmed.endsWith(', completed')) &&
            contextEl.closest('[data-testid="computer-live-window-tab"], [data-testid="computer-live-window-tab-dismiss"]')
          ) {
            const mDismiss = trimmed.match(RE_SCOPED_DISMISS_APP);
            if (mDismiss) return '关闭 ' + mDismiss[1].trim();
            const mAppState = trimmed.match(RE_SCOPED_APP_LIVE_STATE);
            if (mAppState) {
              return mAppState[1].trim() + (mAppState[2] === 'live' ? '，运行中' : '，已完成');
            }
          }
          if (
            trimmed.startsWith('Signed by ') &&
            contextEl.closest('[data-testid="computer-app-policy-signer"], [data-testid="computer-app-policy"]')
          ) {
            const mSign = trimmed.match(RE_SCOPED_SIGNED_BY);
            if (mSign) return '签名机构：' + mSign[1].trim();
          }
          if (
            trimmed.startsWith('Remove ') &&
            contextEl.closest(
              '[data-testid^="manage-marketplace-row"], [data-testid="mcp-app-context-group-item-remove"], [data-testid="mcp-app-context-group-item"]'
            )
          ) {
            const mRemItem = trimmed.match(RE_SCOPED_REMOVE_ITEM);
            if (mRemItem) return '移除 ' + mRemItem[1].trim();
          }
          if (
            trimmed.endsWith(' enabled') &&
            contextEl.closest('[data-testid="chat-automation-card"], [data-testid="chat-automation-card-enabled"]')
          ) {
            const mNameEn = trimmed.match(RE_SCOPED_NAME_ENABLED);
            if (mNameEn) return '“' + mNameEn[1].trim() + '”已启用';
          }
          if (
            trimmed.includes(' of ') &&
            contextEl.closest(
              '[data-testid="inline-audio-time"], [data-testid="inline-video-time"], [data-testid="inline-audio-player"], [data-testid="inline-video-player"]'
            )
          ) {
            const mMediaTime = trimmed.match(RE_SCOPED_MEDIA_TIME_OF);
            if (mMediaTime) return '已播放 ' + mMediaTime[1] + '，共 ' + mMediaTime[2];
          }
          if (
            (trimmed.startsWith('Loading ') ||
              trimmed.endsWith(' loaded') ||
              trimmed.endsWith(' to load') ||
              trimmed.endsWith(' stopped') ||
              trimmed.endsWith(' paused') ||
              trimmed.endsWith(' closed')) &&
            contextEl.closest('[aria-live], [role="status"]')
          ) {
            const mLiveSt = trimmed.match(RE_SCOPED_LIVE_STATUS);
            if (mLiveSt) {
              const stMap = {
                'settings loaded': '设置已加载',
                'failed to load': '加载失败',
                loaded: '已加载',
                stopped: '已停止',
                paused: '已暂停',
                closed: '已关闭'
              };
              return '“' + mLiveSt[1].trim() + '”' + stMap[mLiveSt[2]];
            }
            const mLoadLbl = trimmed.match(RE_SCOPED_LOADING_LABEL);
            if (mLoadLbl) return '正在加载“' + mLoadLbl[1].trim() + '”';
          }
          if (
            (trimmed.endsWith(' setting') || trimmed.endsWith(' Permissions')) &&
            contextEl.closest('[data-testid="permissions-menu"], .settings-modal-container')
          ) {
            const mMachSet = trimmed.match(RE_SCOPED_MACHINE_SETTING);
            if (mMachSet) return '“' + mMachSet[1].trim() + '”的设置';
            const mMachPerm = trimmed.match(RE_SCOPED_MACHINE_PERMS);
            if (mMachPerm) return '“' + mMachPerm[1].trim() + '”的权限';
          }
        }
        if (inSuppressScope && contextEl.closest('[data-testid="rewind-request-step"]')) {
          if (isAttr && !isTruncatedTooltipMirror && contextEl.closest('button')) return baseVal;
          return null;
        }
        return baseVal;
      }
      if (trimmed === 'Plan' && baseVal === '计划' && contextEl.closest('[role="dialog"]')) {
        return '方案套餐';
      }
      if (trimmed === 'Pin' && contextEl.closest('[data-testid="conversation-pin-menu-item"]')) {
        return '置顶';
      }
      if (trimmed === 'Unpin' && contextEl.closest('[data-testid="conversation-pin-menu-item"]')) {
        return '取消置顶';
      }
      if (trimmed === 'Default') {
        if (contextEl.closest('[data-testid="permissions-default-tag"]')) {
          return '全局默认';
        }
        if (contextEl.closest('[data-testid="permissions-preset-option-default"], [data-testid="permissions-selector-trigger"]')) {
          return '敏感确认 (Default)';
        }
        const permOpt = contextEl.closest('[role="option"], [role="menuitem"]');
        const optTxt = permOpt ? permOpt.textContent || '' : '';
        if (optTxt.includes('Ask before sensitive operations') || optTxt.includes('执行敏感操作前进行确认')) {
          return '敏感确认 (Default)';
        }
      }
      if (
        trimmed === 'View' &&
        baseVal === '视图' &&
        contextEl.closest('button') &&
        !contextEl.closest('[aria-haspopup], [role="menuitem"], [role="menu"], header')
      ) {
        return '查看';
      }
      if (trimmed === 'Type' && baseVal === '类型') {
        const pTxt = contextEl.parentElement ? contextEl.parentElement.textContent || '' : '';
        if (/\band select\b|\/plan\b/i.test(pTxt)) return '键入';
      }
      if (trimmed === 'Actions' && baseVal === '操作') {
        const menuContainer = contextEl.closest('[role="menu"], [data-radix-popper-content-wrapper]');
        if (menuContainer && !contextEl.closest('[role="dialog"], [cmdk-list]')) {
          const mTxt = menuContainer.textContent || '';
          if (mTxt.includes('Mentions') || mTxt.includes('提及引用') || mTxt.includes('Add Context') || mTxt.includes('添加上下文')) {
            return '快捷指令 (/)';
          }
        }
      }
      if (trimmed === 'Machine' && baseVal === '整机') {
        const rowContainer = contextEl.closest('div') && contextEl.closest('div').parentElement;
        if (rowContainer && rowContainer.querySelector('[data-testid="new-sidecar-cloud-environment"]')) {
          return '运行主机';
        }
      }
      if (trimmed === 'Blocked' && baseVal === '已阻塞' && !contextEl.closest('[data-testid="conversation-row-sidebar"]')) {
        const aria = contextEl.getAttribute ? contextEl.getAttribute('aria-label') || '' : '';
        if (aria.startsWith('Blocked') || contextEl.closest('[class*="destructive"]')) {
          return '已受限';
        }
      }
      if (trimmed === 'when working') {
        const pTxt = contextEl.parentElement ? contextEl.parentElement.textContent || '' : '';
        if (pTxt.includes('Global Permissions') || pTxt.includes('全局权限')) return '，适用于';
      }
      if ((trimmed === 'in this project' || trimmed === 'in this workspace') && baseVal === undefined) {
        const pTxt = contextEl.parentElement ? contextEl.parentElement.textContent || '' : '';
        if (pTxt.includes('Global Permissions') || pTxt.includes('全局权限') || pTxt.includes('when working') || pTxt.includes('适用于')) {
          return trimmed === 'in this project' ? '当前项目' : '当前工作区';
        }
      }
      if (
        trimmed === 'Manage' &&
        baseVal === undefined &&
        (contextEl.closest(
          '[data-testid="composer-connectors-manage"], [data-testid="computer-stop-all-notice-manage"], [data-testid="browser-site-data-manage-button"], [data-testid="settings-memory-manage-button"], [data-testid="settings-memory-manage-row"], [data-testid="marketplace-switcher-manage"], [data-testid="marketplace-switcher-menu"]'
        ) ||
          (contextEl.closest('button') &&
            contextEl.closest('[role="dialog"]') &&
            /Your plan|当前套餐|当前方案/i.test(
              (contextEl.closest('button').parentElement &&
                contextEl.closest('button').parentElement.parentElement &&
                contextEl.closest('button').parentElement.parentElement.textContent) ||
                ''
            )))
      ) {
        return '管理';
      }
      if ((trimmed === 'Agents' || trimmed === 'People') && baseVal === undefined && contextEl.closest('[data-testid="chat-mention-section-header"]')) {
        return trimmed === 'Agents' ? '智能体' : '成员';
      }
      if (
        (trimmed === 'Finish signing in to' || trimmed === 'in your browser.' || trimmed === 'in your browser') &&
        baseVal === undefined &&
        contextEl.closest('[data-testid="composer-connector-sign-in"]')
      ) {
        return trimmed === 'Finish signing in to' ? '请在浏览器中完成' : '的登录。';
      }
      if (baseVal === undefined && contextEl.closest('[data-testid="context-usage-panel"]')) {
        if (trimmed === '% used') return '% 已用';
        if (trimmed === 'of') return '/';
        if (trimmed === 'Free') return '可用';
      }
      if (trimmed === 'available' && baseVal === undefined && contextEl.closest('[data-testid="banked-resets-count"]')) {
        return ' 次可用';
      }
      if (baseVal === undefined && contextEl.closest('[data-testid="banked-reset-confirm-description"]')) {
        if (trimmed === 'This will restore your') return '这将把您的';
        if (trimmed === 'back to 100% using your') return '恢复至 100%，消耗您';
        if (trimmed === 'soonest-expiring banked reset') return '最早过期的储存重置';
        if (trimmed === 'banked reset') return '的储存重置';
      }
      if (trimmed === 'You have' && baseVal === undefined && contextEl.closest('[data-testid="banked-reset-offer-hint"]')) {
        return '您有';
      }
      if (baseVal === undefined && contextEl.closest('[data-testid="api-keys-section"]')) {
        if (trimmed === 'Add') return '添加';
        if (trimmed === 'to use Gemini models at API pricing for chats on this computer.') {
          return '即可在本机对话中按 API 定价使用 Gemini 模型。';
        }
      }
      if (
        (trimmed === 'Trust' || trimmed === 'Untrust' || trimmed === 'Trusted') &&
        baseVal === undefined &&
        contextEl.closest('[data-testid="folder-trust-control"], [data-testid="workspace-trust-modal"], [data-testid="workspace-trust-restricted-banner"]')
      ) {
        return trimmed === 'Trust' ? '信任' : trimmed === 'Untrust' ? '取消信任' : '已信任';
      }
      if (baseVal === undefined && contextEl.closest('[data-testid="computer-confirmation-card"]')) {
        if (trimmed === 'Approve') return '批准';
        if (trimmed === 'Action') return '操作';
        if (trimmed === 'App') return '应用';
        if (trimmed === 'Window') return '窗口';
        if (trimmed === 'Element') return '元素';
        if (trimmed === 'To') return '对象';
        if (trimmed === 'Site') return '网站';
        if (trimmed === 'Verified') return '已核验';
        if (trimmed === 'In') return '位于';
        if (trimmed === 'Control') return '控件';
        if (trimmed === 'Send') return '发送';
        if (trimmed === 'Purchase') return '购买';
        if (trimmed === 'Authorize') return '授权';
      }
      if (baseVal === undefined && trimmed === 'Command:' && contextEl.closest('[data-testid="permission-trigger-command"]')) {
        return '命令：';
      }
      if (baseVal === undefined && contextEl.closest('[data-testid="permission-upload-details"]')) {
        if (trimmed === 'File') return '文件';
        if (trimmed === 'To') return '目标';
      }
      if (baseVal === undefined && contextEl.closest('[data-testid="replace-skill-modal"]')) {
        if (trimmed === 'A personal skill named') return '名为';
        if (trimmed === 'already exists. Replace it with the selected folder?') {
          return '的个人技能已存在。要用所选文件夹替换它吗？';
        }
        if (trimmed === 'Replace') return '替换';
      }
      if (
        trimmed === 'Queued' &&
        baseVal === undefined &&
        contextEl.closest('[data-testid="session-delivery-chip"], [data-testid="sidebar-agent-thread-mention-badge"]')
      ) {
        return '排队中';
      }
      if ((trimmed === 'Accurate' || trimmed === 'Skip') && baseVal === undefined && contextEl.closest('[data-testid="voice-call-feedback"]')) {
        return trimmed === 'Accurate' ? '内容准确' : '跳过';
      }
      if (
        baseVal === undefined &&
        contextEl.closest('[data-testid="environment-env-vars-section"], [data-testid="environment-network-secrets-section"]')
      ) {
        if (trimmed === 'Replace') return '替换';
        if (trimmed === 'Configure') return '配置';
        if (trimmed === 'Global') return '全局';
      }
      if (baseVal === undefined && contextEl.closest('[data-testid="credential-modal"]')) {
        if (trimmed === 'Key') return '键名';
        if (trimmed === 'Value') return '值';
        if (trimmed === 'Scope') return '作用域';
      }
      if (
        baseVal === undefined &&
        trimmed === 'Repo' &&
        (contextEl.closest('[data-testid="customize-group-by"]') ||
          contextEl.closest('[data-testid="customize-group-by-option-repo"]') ||
          contextEl.closest('[data-testid="group-by-option-repo"]'))
      ) {
        return '仓库';
      }
      if (
        baseVal === undefined &&
        trimmed === 'Status' &&
        (contextEl.closest('[data-testid="customize-group-by"]') ||
          contextEl.closest('[data-testid="customize-group-by-option-status"]') ||
          contextEl.closest('[data-testid="group-by-option-status"]'))
      ) {
        return '状态';
      }
      if (
        baseVal === undefined &&
        contextEl.closest('[data-testid="add-user-mcp-server-form"], [data-testid="custom-mcp-server-form"]')
      ) {
        if (trimmed === 'Name') return '名称';
        if (trimmed === 'Add') return '添加';
        if (trimmed === 'Value') return '值';
        if (trimmed === 'Continue') return '继续';
        if (trimmed === 'Automatic') return '自动';
      }
      if (
        baseVal === undefined &&
        trimmed === 'Tomorrow' &&
        contextEl.closest('[data-testid="conversation-snooze-preset-tomorrow"], [data-testid="conversation-snooze-menu-tomorrow"]')
      ) {
        return '明天';
      }
      if (
        baseVal === undefined &&
        trimmed.endsWith(' is minimized') &&
        contextEl.closest('[data-testid="computer-live-state-minimized"]')
      ) {
        const mMin = trimmed.match(RE_WINDOW_MINIMIZED);
        if (mMin) return mMin[1].trim() + ' 已最小化';
      }
      if (inSuppressScope && contextEl.closest('[data-testid="rewind-request-step"]')) {
        const hasTitleAttr = Boolean(contextEl.getAttribute && contextEl.getAttribute('title'));
        if (!isAttr && !hasTitleAttr && trimmed === 'Rewind to before') return '回退至此之前';
        if (!isAttr && !hasTitleAttr && trimmed === 'Rewind') return '回退';
        if (isAttr && !isTruncatedTooltipMirror && contextEl.closest('button')) return baseVal;
        return null;
      }
      if (trimmed === 'Thinking' && contextEl.closest('[data-testid="model-selector-mode-row"]')) {
        return '思考';
      }
      if (
        trimmed === 'Update' &&
        baseVal === undefined &&
        contextEl.closest(
          '[data-testid="update-confirm-modal-confirm"], [data-testid="plugin-updates-popover"], [data-testid="plugin-updates-row"], [data-testid="plugin-auto-updates-row"], [data-testid="plugin-detail-update-button"], [data-testid="bundle-detail"], [data-testid^="bundle-card-"]'
        )
      ) {
        return '更新';
      }
      if (
        baseVal === undefined &&
        contextEl.closest(
          '[data-testid="plugin-updates-popover"], [data-testid="plugin-updates-row"], [data-testid="plugin-auto-updates-row"]'
        )
      ) {
        if (trimmed === 'Updated') return '已更新';
        if (trimmed === 'Added') return '已添加';
        if (trimmed === 'Removed') return '已移除';
      }
      if (contextEl.closest('[data-testid="settings-sidebar"]')) {
        if (trimmed === 'Preferences') return '偏好设置';
        if (trimmed === 'Agent') return '智能体';
        if (trimmed === 'System') return '系统';
        if (trimmed === 'Voice') return '语音';
        if (trimmed === 'Import') return '导入';
        if (trimmed === 'Devices') return '设备';
      }
      if (contextEl.closest('.settings-modal-container')) {
        if (trimmed === 'Voice' && contextEl.tagName === 'H1') return '语音';
        if (trimmed === 'Devices' && contextEl.tagName === 'H1') return '设备';
        if (
          trimmed === 'Import' &&
          (contextEl.tagName === 'H1' || contextEl.closest('[data-testid="settings-import-section"], [data-testid="settings-import-done"]'))
        ) {
          return '导入';
        }
        if (baseVal === undefined && trimmed === 'Language') return '语言';
        if (baseVal === undefined && trimmed === 'Dictation') return '语音听写';
        if (baseVal === undefined && trimmed === 'Memory') return '记忆';
      }
      if (trimmed === 'Language' && baseVal === undefined && contextEl.closest('[data-testid="response-language-section"]')) {
        return '语言';
      }
      if (
        trimmed === 'Memory' &&
        baseVal === undefined &&
        contextEl.closest('[data-testid="settings-memory-toggle-row"], [data-testid="settings-memory-manage-row"], #memory')
      ) {
        return '记忆';
      }
      if (baseVal === undefined && contextEl.closest('[data-testid="plugin-source-caution-modal"]')) {
        if (trimmed === 'Enable') return '启用';
        if (trimmed === 'Continue') return '继续';
      }
      if (
        baseVal === undefined &&
        contextEl.closest('[data-testid="chat-automation-card"], [data-testid="chat-automation-card-enable"], [data-testid="chat-automation-card-enabled"]')
      ) {
        if (trimmed === 'Enable') return '启用';
        if (trimmed === 'Enabled') return '已启用';
      }
      if (trimmed === 'subagent' && baseVal === undefined && contextEl.closest('[data-testid="running-subagent-group"]')) {
        return '子智能体';
      }
      if (baseVal === undefined && contextEl.closest('[data-testid="sidebar-notification-badge-color-setting-row"]')) {
        if (trimmed === 'Amber') return '琥珀色';
        if (trimmed === 'Red') return '红色';
        if (trimmed === 'Subtle') return '柔和';
      }
      if (
        trimmed === 'Disconnected' &&
        baseVal === undefined &&
        contextEl.closest('[data-testid="local-machine-bridge-status-text"], [data-testid="local-machine-bridge-settings-row"]')
      ) {
        return '已断开连接';
      }
      if (
        trimmed === 'Revert' &&
        baseVal === undefined &&
        contextEl.closest('[data-testid="auto-locale-butter-bar"], [data-testid="auto-locale-butter-bar-revert"]')
      ) {
        return '还原';
      }
      if (
        baseVal === undefined &&
        contextEl.closest(
          '[data-testid="model-selector-panel"], [data-testid="model-selector-item"], [data-testid="model-selector-mode-pill"], [data-testid="model-selector-trigger"], [data-testid^="model-selector-effort"]'
        )
      ) {
        if (trimmed === 'Deprecated') return '已弃用';
        if (trimmed === 'Experimental') return '实验性';
        if (trimmed === 'Unavailable') return '不可用';
        if (trimmed === 'Enterprise') return '企业';
        if (trimmed === 'Policy') return '策略';
        if (trimmed === 'Minimal') return '最低';
        if (trimmed === 'Low') return '低';
        if (trimmed === 'Medium') return '中';
        if (trimmed === 'High') return '高';
        if (trimmed === 'Extra' || trimmed === 'Extra High' || trimmed === 'XHigh') return '极高';
        if (trimmed === 'Max') return '最大';
      }
      if (
        baseVal === undefined &&
        contextEl.closest('[data-testid="manage-marketplace-row-default"], [data-testid^="manage-marketplace-row"], [data-testid="marketplace-switcher-menu"]')
      ) {
        if (trimmed === 'Synced') return '已同步';
        if (trimmed === 'Remove') return '移除';
      }
      if (
        baseVal === undefined &&
        (trimmed === 'Permanently delete' || trimmed === 'this workspace' || trimmed === 'this project')
      ) {
        const dlg = contextEl.closest('[role="dialog"]');
        const pTxt = (contextEl.parentElement && contextEl.parentElement.textContent) || (dlg && dlg.textContent) || '';
        if (dlg && (pTxt.includes('Permanently delete') || pTxt.includes('永久删除'))) {
          if (trimmed === 'Permanently delete') return '永久删除';
          if (trimmed === 'this workspace') return '此工作区';
          if (trimmed === 'this project') return '此项目';
        }
      }
      if (
        trimmed === 'Unpair' &&
        baseVal === undefined &&
        contextEl.closest('[data-testid="rc-status-popover"], [data-testid^="rc-device-row-"]')
      ) {
        return '取消配对';
      }
      if (
        trimmed === 'Zoom' &&
        baseVal === undefined &&
        contextEl.closest('[data-testid="zoomable-media-viewport"], [data-testid="media-viewport-toolbar"], [data-testid="media-zoom-controls"]')
      ) {
        return '缩放';
      }
      if (
        trimmed === 'Desktop' &&
        baseVal === undefined &&
        contextEl.closest('[data-testid="computer-subagent-app-group"], [data-testid="running-items-computer-subagents"]')
      ) {
        return '桌面';
      }
      if (trimmed === 'Go to' && baseVal === undefined) {
        const pTxt = contextEl.parentElement ? contextEl.parentElement.textContent || '' : '';
        if (pTxt.includes('Workspace > Restore to Snapshot') || pTxt.includes('工作区 > 恢复到快照')) {
          return '前往';
        }
      }
      if (baseVal === undefined && Object.prototype.hasOwnProperty.call(COST_POPOVER_LABEL_MAP, trimmed)) {
        const pop = contextEl.closest('[role="dialog"], [data-radix-popper-content-wrapper], [data-floating-ui-portal]');
        const popTxt = pop ? pop.textContent || '' : '';
        if (popTxt && RE_COST_POPOVER_SENTINEL.test(popTxt)) {
          return COST_POPOVER_LABEL_MAP[trimmed];
        }
      }
      if (baseVal === undefined && contextEl.closest('[data-testid="image-diff-view"]')) {
        if (trimmed === 'Before') return '修改前';
        if (trimmed === 'After') return '修改后';
      }
      if (baseVal === undefined && contextEl.closest('[data-testid="project-invites-popover"]')) {
        if (trimmed === 'Admin') return '管理员';
        if (trimmed === 'Member') return '成员';
        if (trimmed === 'Accept') return '接受';
        if (trimmed === 'Decline') return '拒绝';
      }
      if (trimmed === 'Review' && contextEl.closest('[data-testid="artifact-review-trigger"]')) {
        return '审阅';
      }
      if (!isAttr && contextEl.closest('[data-testid="artifact-review-popup"]')) {
        if (trimmed === 'Review') return '查看 ';
        if (trimmed === 'comment') return ' 条评论';
        if (
          trimmed === 's' &&
          (contextEl.tagName === 'H2' || contextEl.tagName === 'SPAN') &&
          /comment|评论/i.test(contextEl.textContent || '')
        ) {
          return '';
        }
      }
      if (trimmed === 'Yes' && baseVal === undefined && contextEl.closest('[data-testid="home-migrate-card-yes"]')) {
        return '是';
      }
      if (trimmed === 'Apps' && baseVal === undefined && contextEl.closest('[data-testid="settings-import-section"]')) {
        return '应用';
      }
      if (trimmed === 'Table' && baseVal === undefined && contextEl.closest('[data-testid="markdown-table-modal"]')) {
        return '表格';
      }
      if (trimmed === 'Reorder' && baseVal === undefined && contextEl.closest('[data-testid="queued-messages-list"]')) {
        return '调整顺序';
      }
      if (
        trimmed === 'Details' &&
        baseVal === undefined &&
        contextEl.closest(
          '[data-testid="permission-mcp-server-header"], [data-testid="permission-tool-summary"], [data-testid="permission-details-toggle"], [data-testid="inline-permission-card"]'
        )
      ) {
        return '详情';
      }
      if (
        baseVal === undefined &&
        contextEl.closest('[data-testid="automation-raw-args"], [data-testid="automation-raw-args-text"]')
      ) {
        if (trimmed === 'Arguments') return '参数';
        if (trimmed === 'Runs') return '运行记录';
      }
      if (trimmed === 'Sources' && baseVal === undefined && contextEl.closest('[data-testid="thinking-collapsible-content"]')) {
        return '参考来源';
      }
      return baseVal;
    }

    function formatGuidedModeLabelZh(rawMode) {
      const m = String(rawMode || '').trim();
      if (!m) return '';
      if (m === 'Thinking') return '思考';
      return lookupRawDict(m) || m;
    }

    function lookupRawDict(trimmed) {
      if (Object.prototype.hasOwnProperty.call(DICT, trimmed)) {
        return DICT[trimmed];
      }
      if (trimmed.indexOf(' ') !== -1) {
        return LOWER_DICT[trimmed.toLowerCase()];
      }
      return undefined;
    }

    function replaceTrimmed(raw, trimmed, replacement) {
      return raw.replace(trimmed, () => replacement);
    }

    function computeTextTranslation(raw, contextEl) {
      if (!raw) return null;
      const trimmed = raw.trim();
      if (!trimmed) return null;

      // 1. 无原型静态词典 O(1) 精确匹配（多词附 Sentence/Title Case 大小写回退）+ 上下文消歧（附句尾句号自动回退；函数式 replace 防止 $&/$1 二次展开）
      const rawHit = lookupRawDict(trimmed);
      if (rawHit === undefined && !RE_HAS_ALPHA.test(trimmed)) return null;
      let replacement = resolveContextualDictTranslation(trimmed, contextEl, rawHit, false);
      if (replacement === null) return null;
      if (typeof replacement !== 'string' && trimmed.endsWith('.')) {
        const stem = trimmed.slice(0, -1);
        const stemHit = lookupRawDict(stem);
        if (stemHit !== undefined || CONTEXTUAL_EXACT_KEYS.has(stem) || stem.endsWith(' is minimized')) {
          const withoutDot = resolveContextualDictTranslation(stem, contextEl, stemHit, false);
          if (withoutDot === null) return null;
          if (typeof withoutDot === 'string') {
            replacement = withoutDot.endsWith('。') ? withoutDot : withoutDot + '。';
          }
        }
      }
      if (typeof replacement === 'string') {
        if (RE_HAS_CJK.test(replacement) && RE_PURE_ALPHA.test(raw)) {
          return replacement;
        }
        return replaceTrimmed(raw, trimmed, replacement);
      }

      // 2. 快速短路：不含任何英文字母直接跳过动态正则
      if (!RE_HAS_ALPHA.test(trimmed)) return null;

      const isSwarmFrame = typeof IS_SWARM_PLUGIN_FRAME !== 'undefined' && IS_SWARM_PLUGIN_FRAME;

      // 3. 首字符 O(1) 分流动态正则匹配
      const c0 = trimmed.charCodeAt(0);
      if (c0 >= 48 && c0 <= 57) {
        // 以数字 '0'-'9' 开头
        const mPct = trimmed.match(RE_PCT_LEFT);
        if (mPct) return replaceTrimmed(raw, trimmed, mPct[1] + '% 剩余');
        const mPctCtx = trimmed.match(RE_PCT_CONTEXT_USED);
        if (mPctCtx) return replaceTrimmed(raw, trimmed, '上下文窗口已占用 ' + mPctCtx[1] + '%');
        const mBankAvail = trimmed.match(RE_BANKED_N_AVAILABLE);
        if (
          mBankAvail &&
          (/banked\s+resets?/i.test(trimmed) ||
            (contextEl && contextEl.closest && contextEl.closest('[data-testid="banked-resets-section"], [data-testid="banked-resets-count"], [data-testid="input-box-notification-card-badge"]')))
        ) {
          return replaceTrimmed(raw, trimmed, mBankAvail[1] + ' 次可用');
        }
        const mBankLeft = trimmed.match(RE_BANKED_N_LEFT);
        if (mBankLeft && contextEl && contextEl.closest && contextEl.closest('[data-testid="banked-resets-section"]')) {
          return replaceTrimmed(raw, trimmed, '剩余 ' + mBankLeft[1] + ' 次');
        }
        const mWinComb = trimmed.match(RE_WINDOW_LIMIT_COMBINED);
        if (mWinComb) {
          const u = UNIT_MAP_SHORT[mWinComb[2].toLowerCase()] || mWinComb[2];
          return replaceTrimmed(raw, trimmed, mWinComb[1] + ' ' + u + '限额，' + formatCompactDurationZh(mWinComb[3]) + '后重置');
        }
        const mWin = trimmed.match(RE_WINDOW_LIMIT);
        if (mWin) {
          const u = UNIT_MAP_SHORT[mWin[2].toLowerCase()] || mWin[2];
          return replaceTrimmed(raw, trimmed, mWin[1] + ' ' + u + '限额');
        }
        const mRel = trimmed.match(RE_REL_TIME);
        if (mRel) {
          const unit = REL_UNIT_MAP[mRel[2].toLowerCase()] || mRel[2];
          return replaceTrimmed(raw, trimmed, mRel[1] + ' ' + unit + '前');
        }
        const mTasksDone = trimmed.match(RE_SWARM_OF_TASKS_DONE);
        if (mTasksDone) return replaceTrimmed(raw, trimmed, '已完成 ' + mTasksDone[1] + ' / ' + mTasksDone[2] + ' 项任务');
        const mOfDone = trimmed.match(RE_SWARM_OF_DONE);
        if (mOfDone) return replaceTrimmed(raw, trimmed, '已完成 ' + mOfDone[1] + ' / ' + mOfDone[2]);
        const mThreadsOpen = trimmed.match(RE_SWARM_THREADS_OPEN);
        if (mThreadsOpen) return replaceTrimmed(raw, trimmed, mThreadsOpen[1] + ' 个进行中的话题');
        const mUpdCnt = trimmed.match(RE_UPDATES_COUNT);
        if (mUpdCnt) return replaceTrimmed(raw, trimmed, mUpdCnt[1] + ' 条进展');
        const mSteps = trimmed.match(RE_STEPS_CHIP);
        if (mSteps) return replaceTrimmed(raw, trimmed, mSteps[1] + ' 步');
        const mDays = trimmed.match(RE_DAYS_COUNT);
        if (mDays) return replaceTrimmed(raw, trimmed, mDays[1] + ' 天');
        const mSecs = trimmed.match(RE_SECONDS_COUNT);
        if (mSecs) return replaceTrimmed(raw, trimmed, mSecs[1] + ' 秒');
        const mFilesChg = trimmed.match(RE_FILES_CHANGED);
        if (mFilesChg) return replaceTrimmed(raw, trimmed, mFilesChg[1] + ' 个文件变更');
        const mToolsSignIn = trimmed.match(RE_TOOLS_SIGN_IN);
        if (mToolsSignIn) return replaceTrimmed(raw, trimmed, mToolsSignIn[1] + ' 个工具 · 登录以启用更多');
        const mTools = trimmed.match(RE_TOOLS);
        if (mTools) return replaceTrimmed(raw, trimmed, mTools[1] + ' 个工具');
        const mDemoted = trimmed.match(RE_DEMOTED);
        if (mDemoted) return replaceTrimmed(raw, trimmed, mDemoted[1] + ' 项已降级');
        const mExcluded = trimmed.match(RE_EXCLUDED);
        if (mExcluded) return replaceTrimmed(raw, trimmed, mExcluded[1] + ' 项已排除');
        const mToolsExcl = trimmed.match(RE_TOOLS_EXCLUDED);
        if (mToolsExcl) return replaceTrimmed(raw, trimmed, mToolsExcl[1] + ' 个工具已排除');
        const mActiveConvs = trimmed.match(RE_ACTIVE_CONVS);
        if (mActiveConvs) return replaceTrimmed(raw, trimmed, mActiveConvs[1] + ' 个进行中的会话');
        const mProjects = trimmed.match(RE_PROJECTS_COUNT);
        if (mProjects) return replaceTrimmed(raw, trimmed, mProjects[1] + ' 个项目');
        const mCallsMb = trimmed.match(RE_CALLS_MB);
        if (mCallsMb) return replaceTrimmed(raw, trimmed, mCallsMb[1] + ' 次通话 · ' + mCallsMb[2]);
        const mInvitesRev = trimmed.match(RE_N_INVITES_REVIEW);
        if (mInvitesRev) return replaceTrimmed(raw, trimmed, mInvitesRev[1] + ' 个邀请，查看项目邀请');
        const mInvites = trimmed.match(RE_N_INVITES);
        if (mInvites) return replaceTrimmed(raw, trimmed, mInvites[1] + ' 个邀请');
        const mProjInvites = trimmed.match(RE_N_PROJECT_INVITATIONS);
        if (mProjInvites) return replaceTrimmed(raw, trimmed, mProjInvites[1] + ' 个项目邀请');
        const mImpRules = trimmed.match(RE_IMPORT_RULES_COUNT);
        if (mImpRules) return replaceTrimmed(raw, trimmed, '来自所选应用的 ' + mImpRules[1] + ' 条规则');
        const mImpSkills = trimmed.match(RE_IMPORT_SKILLS_MCP_COUNT);
        if (mImpSkills) return replaceTrimmed(raw, trimmed, '来自所选应用的 ' + mImpSkills[1] + ' 项技能、MCP 服务器与工具');
        const mImpSess = trimmed.match(RE_IMPORT_SESSIONS_COUNT);
        if (mImpSess) return replaceTrimmed(raw, trimmed, '过去 30 天内的 ' + mImpSess[1] + ' 个本地会话');
        const mItemsSel = trimmed.match(RE_ITEMS_SELECTED);
        if (mItemsSel) return replaceTrimmed(raw, trimmed, '已选择 ' + mItemsSel[1] + ' 项');
        const mChatsSkip = trimmed.match(RE_CHATS_ALREADY_IMPORTED);
        if (mChatsSkip) return replaceTrimmed(raw, trimmed, '已有 ' + mChatsSkip[1] + ' 个会话导入过，已自动跳过。');
        const mAutoUpdSetup = trimmed.match(RE_AUTO_UPDATED_SETUP);
        if (mAutoUpdSetup) {
          return replaceTrimmed(raw, trimmed, mAutoUpdSetup[1] + ' 个已自动更新 · ' + mAutoUpdSetup[2] + ' 个需要设置');
        }
        const mNAutoUpd = trimmed.match(RE_N_AUTO_UPDATED);
        if (mNAutoUpd) return replaceTrimmed(raw, trimmed, mNAutoUpd[1] + ' 个已自动更新');
        const mNAutoPlugSetup = trimmed.match(RE_N_AUTO_UPDATED_PLUGIN_SETUP);
        if (mNAutoPlugSetup) return replaceTrimmed(raw, trimmed, mNAutoPlugSetup[1] + ' 个自动更新的插件需要设置');
        const mNPlugAuto = trimmed.match(RE_N_PLUGINS_AUTO_UPDATED);
        if (mNPlugAuto) return replaceTrimmed(raw, trimmed, mNPlugAuto[1] + ' 个插件已自动更新');
        const mNPlugUpdAvail = trimmed.match(RE_N_PLUGIN_UPDATES_AVAIL);
        if (mNPlugUpdAvail) return replaceTrimmed(raw, trimmed, '有 ' + mNPlugUpdAvail[1] + ' 项插件更新可用');
        const mNUpdAvail = trimmed.match(RE_N_UPDATES_AVAIL);
        if (mNUpdAvail) return replaceTrimmed(raw, trimmed, '有 ' + mNUpdAvail[1] + ' 项可用更新');
        const mNUpdFail = trimmed.match(RE_N_UPDATES_FAILED);
        if (mNUpdFail) return replaceTrimmed(raw, trimmed, mNUpdFail[1] + ' 项更新失败：' + mNUpdFail[2].trim());
        const mNPlugAllBlk = trimmed.match(RE_N_PLUGINS_ALL_BLOCKED);
        if (mNPlugAllBlk) {
          return replaceTrimmed(raw, trimmed, mNPlugAllBlk[1] + ' 个插件。此组合包中的所有插件均已被组织策略阻止。');
        }
        const mNPlugRemBlk = trimmed.match(RE_N_PLUGINS_REM_BLOCKED);
        if (mNPlugRemBlk) {
          return replaceTrimmed(raw, trimmed, mNPlugRemBlk[1] + ' 个插件。其余插件已被组织策略阻止。');
        }
        const mNPlugSkip = trimmed.match(RE_N_PLUGINS_BLOCKED_SKIPPED);
        if (mNPlugSkip) return replaceTrimmed(raw, trimmed, '已跳过 ' + mNPlugSkip[1] + ' 个被组织策略阻止的插件。');
        const mNPlugOnly = trimmed.match(RE_N_PLUGINS_ONLY);
        if (mNPlugOnly) return replaceTrimmed(raw, trimmed, mNPlugOnly[1] + ' 个插件' + (mNPlugOnly[2] ? '。' : ''));
        const mNRem = trimmed.match(RE_N_REMOVED);
        if (mNRem) return replaceTrimmed(raw, trimmed, '已移除 ' + mNRem[1] + ' 项');
        const mNRemDev = trimmed.match(RE_N_REMOTE_DEVICES_CONN);
        if (mNRemDev) return replaceTrimmed(raw, trimmed, '已有 ' + mNRemDev[1] + ' 台远程设备连接到此计算机。');
        const mNCookies = trimmed.match(RE_N_COOKIES);
        if (mNCookies) return replaceTrimmed(raw, trimmed, mNCookies[1] + ' 条 Cookie');
        const mNApps = trimmed.match(RE_N_APPS);
        if (mNApps) return replaceTrimmed(raw, trimmed, mNApps[1] + ' 个应用');
        const mNRunning = trimmed.match(RE_N_RUNNING);
        if (mNRunning) return replaceTrimmed(raw, trimmed, mNRunning[1] + ' 项运行中');
        const mNSelected = trimmed.match(RE_N_SELECTED);
        if (mNSelected) return replaceTrimmed(raw, trimmed, '已选择 ' + mNSelected[1] + ' 项');
        const mNMinutes = trimmed.match(RE_N_MINUTES);
        if (mNMinutes) return replaceTrimmed(raw, trimmed, mNMinutes[1] + ' 分钟');
        const mNHours = trimmed.match(RE_N_HOURS);
        if (mNHours) return replaceTrimmed(raw, trimmed, mNHours[1] + ' 小时');
        const mMultiDur = trimmed.match(RE_MULTI_DURATION_PAIR);
        if (mMultiDur) return replaceTrimmed(raw, trimmed, formatLongDurationZh(trimmed));
        const mNCommentsOn = trimmed.match(RE_N_COMMENTS_ON_TITLE);
        if (mNCommentsOn) {
          return replaceTrimmed(
            raw,
            trimmed,
            '针对“' + mNCommentsOn[2].trim() + '”的 ' + mNCommentsOn[1] + ' 条评论' + (mNCommentsOn[3] ? '，点击打开' : '')
          );
        }
        const mPlugSync = trimmed.match(RE_PLUGINS_SYNCED);
        if (mPlugSync) {
          return replaceTrimmed(raw, trimmed, mPlugSync[1] + ' 个插件 · 上次同步：' + formatSyncedTimeZh(mPlugSync[2]));
        }
        const mPlugMaint = trimmed.match(RE_PLUGINS_MAINTAINED);
        if (mPlugMaint) {
          return replaceTrimmed(raw, trimmed, mPlugMaint[1] + ' 个插件 · 由 ' + mPlugMaint[2].trim() + ' 维护');
        }
        return null;
      }

      if (c0 === 43) {
        const mPlusAddRem = trimmed.match(RE_PLUS_ADDED_REMOVED);
        if (mPlusAddRem) return replaceTrimmed(raw, trimmed, '+' + mPlusAddRem[1] + ' 新增 · ' + mPlusAddRem[2] + ' 移除');
        const mPlusAdd = trimmed.match(RE_PLUS_ADDED);
        if (mPlusAdd) return replaceTrimmed(raw, trimmed, '+' + mPlusAdd[1] + ' 新增');
      }

      if (
        trimmed.length < 64 &&
        (c0 === 0x2318 || c0 === 0x2325 || c0 === 0x23ce || c0 === 0x21a9 || c0 === 65 || c0 === 67 || c0 === 69)
      ) {
        const mQueueHint = trimmed.match(RE_QUEUED_SHORTCUT_HINT);
        if (mQueueHint) {
          return replaceTrimmed(raw, trimmed, mQueueHint[1] + ' ' + QUEUED_SHORTCUT_HINT_MAP[mQueueHint[2]]);
        }
      }

      if (trimmed.includes('· Expires ')) {
        const mBankExp = trimmed.match(RE_BANKED_RESET_EXPIRES);
        if (mBankExp) {
          const covRaw = mBankExp[1] ? mBankExp[1].trim() : '';
          const covZh = covRaw ? lookupRawDict(covRaw) || covRaw : '';
          const prefix = covZh ? covZh + ' · ' : '· ';
          return replaceTrimmed(raw, trimmed, prefix + '过期时间：' + mBankExp[2].trim() + '（剩余 ' + mBankExp[3] + ' 天）');
        }
      }
      if (trimmed.includes('ready to import')) {
        const mReadyImp = trimmed.match(RE_ROOT_ITEMS_READY_IMPORT);
        if (mReadyImp) {
          return replaceTrimmed(raw, trimmed, mReadyImp[1].trim() + ' · ' + mReadyImp[2] + ' 项可导入');
        }
      }
      if (trimmed.includes('blocked by organization policy')) {
        const mOrgBlock = trimmed.match(RE_BLOCKED_BY_ORG_POLICY);
        if (mOrgBlock) {
          return replaceTrimmed(raw, trimmed, mOrgBlock[1].trim() + ' 已被组织策略阻止');
        }
      }
      if (trimmed.includes('be controlled by Computer Use')) {
        const mCuBrowser = trimmed.match(RE_BROWSER_BLOCKED_BY_CU);
        if (mCuBrowser) {
          const tailLow = mCuBrowser[2].toLowerCase();
          const tailZh = tailLow.includes('disabled by your organization')
            ? '您的组织管理员已停用浏览器操作。'
            : tailLow.includes('set up browser use')
            ? '请在“浏览器设置”中配置浏览器操作以处理网页。'
            : '浏览器操作当前无法处理网页。';
          return replaceTrimmed(raw, trimmed, mCuBrowser[1].trim() + ' 无法由桌面操控控制。' + tailZh);
        }
      }
      if (trimmed.endsWith('connected to this computer.')) {
        const mDevConn = trimmed.match(RE_DEVICE_CONNECTED_COMPUTER);
        if (mDevConn) {
          return replaceTrimmed(raw, trimmed, mDevConn[1].trim() + ' 已连接到此计算机。');
        }
      }
      if (trimmed.includes('· Connected ')) {
        const mCliConn = trimmed.match(RE_CLIENT_CONNECTED_STATE);
        if (mCliConn) {
          const tailZh = mCliConn[3]
            ? mCliConn[3] + (/^h/i.test(mCliConn[4]) ? ' 小时前连接' : ' 分钟前连接')
            : '刚刚连接';
          return replaceTrimmed(raw, trimmed, mCliConn[1].trim() + ' · ' + tailZh);
        }
      }
      if (trimmed.includes('· Maintained by ')) {
        const mStMaint = trimmed.match(RE_STATUS_MAINTAINED);
        if (mStMaint) {
          const stRaw = mStMaint[1].trim();
          const stZh = stRaw === 'Synced' ? '已同步' : lookupRawDict(stRaw) || stRaw;
          return replaceTrimmed(raw, trimmed, stZh + ' · 由 ' + mStMaint[2].trim() + ' 维护');
        }
      }
      if (trimmed.includes('has not synced yet. Its plugins show up here')) {
        const mMktNotSync = trimmed.match(RE_MKT_NOT_SYNCED_YET);
        if (mMktNotSync) {
          return replaceTrimmed(raw, trimmed, mMktNotSync[1].trim() + ' 尚未同步，同步后其中的插件会显示在此处。');
        }
      }
      if (trimmed.endsWith(' permissions are unavailable')) {
        const mMachUnavail = trimmed.match(RE_MACHINE_PERMS_UNAVAIL);
        if (mMachUnavail) {
          return replaceTrimmed(raw, trimmed, '“' + mMachUnavail[1].trim() + '”的权限不可用');
        }
      }
      if (c0 === 183) {
        return null;
      }

      const firstUpper = trimmed[0].toUpperCase();
      if (firstUpper === 'B') {
        const mBackModes = trimmed.match(RE_BACK_TO_MODES);
        if (mBackModes) {
          return replaceTrimmed(raw, trimmed, '返回模式列表，为 ' + formatGuidedModeLabelZh(mBackModes[1]) + ' 选择模型');
        }
        const mSlowEmbed = trimmed.match(RE_BLOCKED_OR_SLOW_EMBED);
        if (mSlowEmbed) {
          const wsRaw = mSlowEmbed[1].trim();
          const wsZh = wsRaw === 'Workspace' ? '工作区' : lookupRawDict(wsRaw) || wsRaw;
          return replaceTrimmed(raw, trimmed, '内嵌加载受阻或较慢，请改在 ' + wsZh + ' 中打开。');
        }
        const mBringApps = trimmed.match(RE_BRING_FROM_CODING_APPS);
        if (mBringApps) {
          return replaceTrimmed(
            raw,
            trimmed,
            '将其他编程应用中的规则、技能、MCP 服务器及近期本地会话导入 ' + mBringApps[1].trim() + '。'
          );
        }
        const mBillNotEn = trimmed.match(RE_BILLING_NOT_ENABLED_ORG);
        if (mBillNotEn) {
          return replaceTrimmed(
            raw,
            trimmed,
            '您所在组织尚未启用结算功能，请联系管理员前往 Gemini 管理控制台（' + mBillNotEn[1].trim() + '）检查结算设置。'
          );
        }
      } else if (firstUpper === 'C') {
        const mChooseMode = trimmed.match(RE_CHOOSE_MODEL_FOR);
        if (mChooseMode) {
          return replaceTrimmed(raw, trimmed, '为 ' + formatGuidedModeLabelZh(mChooseMode[1]) + ' 选择模型');
        }
        const mChangeMode = trimmed.match(RE_CHANGE_MODE_MODEL);
        if (mChangeMode) {
          const modeZh = formatGuidedModeLabelZh(mChangeMode[1]);
          let mName = mChangeMode[2].trim();
          let noteZh = '';
          const dotIdx = mName.indexOf('. ');
          if (dotIdx > 0) {
            const maybeNote = mName.slice(dotIdx + 2).trim();
            const noteStem = maybeNote.endsWith('.') ? maybeNote.slice(0, -1).trim() : maybeNote;
            const noteHit =
              lookupRawDict(maybeNote) ||
              (noteStem !== maybeNote ? lookupRawDict(noteStem) : undefined) ||
              translateQuotaExhaustedZh(maybeNote);
            if (typeof noteHit === 'string' && noteHit) {
              mName = mName.slice(0, dotIdx).trim();
              noteZh = '（' + noteHit.replace(/。$/, '') + '）';
            }
          }
          return replaceTrimmed(raw, trimmed, '更改 ' + modeZh + ' 模型，当前：' + mName + noteZh);
        }
        const mCtxFull = trimmed.match(RE_CONTEXT_WINDOW_FULL);
        if (mCtxFull) {
          const prefix = mCtxFull[1] ? '上下文窗口约已占用 ' : '上下文窗口已占用 ';
          const suffix = mCtxFull[3] ? '，上次回复后已压缩' : '';
          return replaceTrimmed(raw, trimmed, prefix + mCtxFull[2] + '%' + suffix);
        }
        const mRestartApply = trimmed.match(RE_RESTART_TO_APPLY);
        if (mRestartApply) {
          return replaceTrimmed(raw, trimmed, '重启 ' + mRestartApply[1].trim() + ' 后生效。');
        }
        const mImpCookies = trimmed.match(RE_COULD_NOT_IMPORT_COOKIES);
        if (mImpCookies) {
          return replaceTrimmed(raw, trimmed, '无法导入 ' + mImpCookies[1].trim() + ' 的 Cookie。');
        }
        const mCloudProj = trimmed.match(RE_SURFACE_PROJECT_BRANCH);
        if (mCloudProj) {
          return replaceTrimmed(raw, trimmed, (mCloudProj[1] === 'Cloud' ? '云端' : '远程') + '项目 (' + mCloudProj[2].trim() + ')');
        }
        const mCombExceed = trimmed.match(RE_COMBINED_EXCEEDS);
        if (mCombExceed) {
          return replaceTrimmed(raw, trimmed, '单条消息的附件总大小不能超过 ' + mCombExceed[1].trim() + '。');
        }
        const mPermCmd = trimmed.match(RE_PERM_COMMAND);
        if (
          mPermCmd &&
          contextEl &&
          contextEl.closest &&
          contextEl.closest('[data-testid="permission-details-toggle"], [data-testid="permission-trigger-command"]')
        ) {
          return replaceTrimmed(raw, trimmed, '命令：' + mPermCmd[1].trim());
        }
        const mChgPerms = trimmed.match(RE_CHANGE_PERMS_ON_MACHINE);
        if (mChgPerms) return replaceTrimmed(raw, trimmed, '在“' + mChgPerms[1].trim() + '”上更改权限');
        const mImpCatC = trimmed.match(RE_IMPORT_CATEGORY_COUNT);
        if (mImpCatC) return replaceTrimmed(raw, trimmed, IMPORT_CATEGORY_MAP[mImpCatC[1]] + '（' + mImpCatC[2] + '）');
        const mChooseBring = trimmed.match(RE_CHOOSE_BRING_FROM_APP);
        if (mChooseBring) {
          return replaceTrimmed(
            raw,
            trimmed,
            '请选择要从 ' + mChooseBring[1].trim() + ' 导入的内容，您现有的配置不会受到影响。'
          );
        }
        const mClickLoadHost = trimmed.match(RE_CLICK_LOAD_FROM_HOST);
        if (mClickLoadHost) {
          const kind = mClickLoadHost[1] ? (mClickLoadHost[1].toLowerCase() === 'audio' ? '音频' : '视频') : '';
          return replaceTrimmed(raw, trimmed, '点击从 ' + mClickLoadHost[2].trim() + ' 加载' + kind);
        }
        const mCommentOn = trimmed.match(RE_COMMENT_ON_TITLE);
        if (mCommentOn) {
          return replaceTrimmed(
            raw,
            trimmed,
            '针对“' + mCommentOn[1].trim() + '”的评论' + (mCommentOn[2] ? '，点击打开' : '')
          );
        }
        const mAddMktErr = trimmed.match(RE_COULD_NOT_ADD_MKT);
        if (mAddMktErr) return replaceTrimmed(raw, trimmed, '无法添加插件市场：' + mAddMktErr[1].trim());
        const mCacheRate = trimmed.match(RE_RATE_PER_1M_TOKENS);
        if (mCacheRate) return replaceTrimmed(raw, trimmed, '缓存：' + mCacheRate[2].trim() + ' / 1M tokens');
        const mCfgEnv = trimmed.match(RE_CONFIG_REMOTE_ENVIRONMENTS);
        if (mCfgEnv) {
          const surfRaw = mCfgEnv[1].trim();
          const surfZh = surfRaw === 'Cloud' ? '云端' : surfRaw === 'Remote' ? '远程' : lookupRawDict(surfRaw) || surfRaw;
          return replaceTrimmed(
            raw,
            trimmed,
            '配置本地和 ' + surfZh + ' 环境的远程控制、网络密钥、环境变量与运行时设置。'
          );
        }
        const mConfirmIn = trimmed.match(RE_CONFIRM_ACTION_IN);
        if (mConfirmIn) return replaceTrimmed(raw, trimmed, '确认 ' + mConfirmIn[1].trim() + ' 中的操作');
        const mConnAgo = trimmed.match(RE_CONNECTED_AGO);
        if (mConnAgo) {
          return replaceTrimmed(raw, trimmed, mConnAgo[1] + (/^h/i.test(mConnAgo[2]) ? ' 小时前连接' : ' 分钟前连接'));
        }
        const mConvTitle = trimmed.match(RE_CONVERSATION_TITLE);
        if (mConvTitle) return replaceTrimmed(raw, trimmed, '所属对话：' + mConvTitle[1].trim());
        const mCostSum = trimmed.match(RE_COST_SUMMARY);
        if (mCostSum) return replaceTrimmed(raw, trimmed, '费用摘要：' + mCostSum[1].trim());
        const mCostSecC = trimmed.match(RE_COST_SECTION_HEADER);
        if (mCostSecC) return replaceTrimmed(raw, trimmed, '累计总计（' + mCostSecC[2] + '）');
        const mImpNSites = trimmed.match(RE_COULDNT_IMPORT_N_SITES);
        if (mImpNSites) return replaceTrimmed(raw, trimmed, '无法导入 ' + mImpNSites[1] + ' 个网站的 Cookie，请重试。');
        const mImpSiteRetry = trimmed.match(RE_COULDNT_IMPORT_SITE_RETRY);
        if (mImpSiteRetry) return replaceTrimmed(raw, trimmed, '无法导入 ' + mImpSiteRetry[1].trim() + ' 的 Cookie，请重试。');
      } else if (firstUpper === 'S') {
        const mSignInSurf = trimmed.match(RE_SIGN_IN_SURFACE);
        if (mSignInSurf) {
          return replaceTrimmed(raw, trimmed, '登录 ' + mSignInSurf[1].trim() + '（' + (mSignInSurf[2] === 'Cloud' ? '云端' : '远程') + '）');
        }
        const mSignInPanel = trimmed.match(RE_SIGN_IN_FROM_PANEL);
        if (mSignInPanel) {
          return replaceTrimmed(raw, trimmed, '请从 ' + mSignInPanel[1].trim() + ' 面板登录。');
        }
        const mSignInUse = trimmed.match(RE_SIGN_IN_TO_USE);
        if (mSignInUse) {
          return replaceTrimmed(raw, trimmed, '登录后即可使用 ' + mSignInUse[1].trim() + '！');
        }
        const mSignInApp = trimmed.match(RE_SIGN_IN_TO_APP);
        if (mSignInApp) {
          return replaceTrimmed(raw, trimmed, '登录 ' + mSignInApp[1].trim());
        }
        const mSettingsBar = trimmed.match(RE_SETTINGS_TITLE_BAR);
        if (mSettingsBar && contextEl && contextEl.closest && contextEl.closest('[data-testid="settings-title-bar-text"]')) {
          const secRaw = mSettingsBar[1].trim();
          const secZh =
            secRaw === 'Voice' ? '语音' : secRaw === 'Import' ? '导入' : secRaw === 'Devices' ? '设备' : lookupRawDict(secRaw) || secRaw;
          return replaceTrimmed(raw, trimmed, '系统设置 - ' + secZh);
        }
        const mSelWsCur = trimmed.match(RE_SELECT_WORKSPACE_CUR);
        if (mSelWsCur) {
          const badge = mSelWsCur[2] ? '（' + (lookupRawDict(mSelWsCur[2].trim()) || mSelWsCur[2].trim()) + '）' : '';
          return replaceTrimmed(raw, trimmed, '选择工作区，当前：' + mSelWsCur[1].trim() + badge);
        }
        const mImpCatS = trimmed.match(RE_IMPORT_CATEGORY_COUNT);
        if (mImpCatS) return replaceTrimmed(raw, trimmed, IMPORT_CATEGORY_MAP[mImpCatS[1]] + '（' + mImpCatS[2] + '）');
        const mStopAllN = trimmed.match(RE_STOP_ALL_N_ITEMS);
        if (mStopAllN) return replaceTrimmed(raw, trimmed, '停止全部 ' + mStopAllN[1] + ' 项');
        const mSubColon = trimmed.match(RE_SUBAGENT_COLON);
        if (mSubColon) return replaceTrimmed(raw, trimmed, '子智能体：' + mSubColon[1].trim());
        const mSyncedTm = trimmed.match(RE_SYNCED_TIME);
        if (mSyncedTm) return replaceTrimmed(raw, trimmed, '上次同步：' + formatSyncedTimeZh(mSyncedTm[1]));
        const mSeeAll = trimmed.match(RE_SEE_ALL);
        if (mSeeAll) return replaceTrimmed(raw, trimmed, '查看全部 (' + mSeeAll[1] + ')');
        const mBreakdowns = trimmed.match(RE_SHOW_BREAKDOWNS);
        if (mBreakdowns) return replaceTrimmed(raw, trimmed, '展开明细 (' + mBreakdowns[1] + ' 项)');
        const mMoreSub = trimmed.match(RE_SHOW_MORE_SUBAGENTS);
        if (mMoreSub) return replaceTrimmed(raw, trimmed, '显示另外 ' + mMoreSub[1] + ' 个子智能体');
        const mStartSub = trimmed.match(RE_START_SUBAGENTS);
        if (mStartSub) {
          const verb = mStartSub[1].toLowerCase() === 'starting' ? '正在启动 ' : '已启动 ';
          return replaceTrimmed(raw, trimmed, verb + mStartSub[2] + ' 个子智能体');
        }
        const mShowMore = trimmed.match(RE_SHOW_N_MORE);
        if (mShowMore) {
          return replaceTrimmed(
            raw,
            trimmed,
            mShowMore[2]
              ? '再显示 ' + mShowMore[1] + ' 项（剩余 ' + mShowMore[2] + ' 项）'
              : '再显示 ' + mShowMore[1] + ' 项'
          );
        }
        const mSavedKey = trimmed.match(RE_SAVED_API_KEY_ENDING);
        if (mSavedKey) {
          return replaceTrimmed(raw, trimmed, '已保存尾号为 ' + mSavedKey[1].trim() + ' 的 Gemini API 密钥');
        }
        const mEarlierPosts = trimmed.match(RE_SWARM_SHOW_EARLIER_POSTS);
        if (mEarlierPosts) {
          return replaceTrimmed(raw, trimmed, '显示更早的 ' + mEarlierPosts[1] + ' 条发言（还有 ' + mEarlierPosts[2] + ' 条更早）');
        }
        const mSearchGoogle = trimmed.match(RE_SEARCH_GOOGLE);
        if (mSearchGoogle) return replaceTrimmed(raw, trimmed, '使用 Google 搜索“' + mSearchGoogle[1] + '”');
        const mSearchDomain = trimmed.match(RE_SEARCH_DOMAIN_FOR);
        if (mSearchDomain) {
          return replaceTrimmed(
            raw,
            trimmed,
            (mSearchDomain[1] === 'Searching' ? '正在 ' : '已在 ') + mSearchDomain[2] + ' 中搜索“' + mSearchDomain[3] + '”'
          );
        }
        const mSendIn = trimmed.match(RE_SEND_IN_APP);
        if (mSendIn) return replaceTrimmed(raw, trimmed, '在 ' + mSendIn[1].trim() + ' 中发送');
        const mShareIn = trimmed.match(RE_SHARE_IN_APP);
        if (mShareIn) return replaceTrimmed(raw, trimmed, '在 ' + mShareIn[1].trim() + ' 中分享');
        const mSetupPlugN = trimmed.match(RE_SETUP_REQ_UPDATING_PLUGINS);
        if (mSetupPlugN) return replaceTrimmed(raw, trimmed, '需要完成设置以完成 ' + mSetupPlugN[1] + ' 个插件的更新');
        const mSetupPlugName = trimmed.match(RE_SETUP_REQ_UPDATING_NAME);
        if (mSetupPlugName) return replaceTrimmed(raw, trimmed, '需要完成设置以完成“' + mSetupPlugName[1].trim() + '”的更新');
        const mCostSecS = trimmed.match(RE_COST_SECTION_HEADER);
        if (mCostSecS) return replaceTrimmed(raw, trimmed, '子智能体（' + mCostSecS[2] + '）');
        const mSysDef = trimmed.match(RE_SYSTEM_DEFAULT_APP);
        if (mSysDef) return replaceTrimmed(raw, trimmed, '系统默认（' + mSysDef[1].trim() + '）');
        const activeSearch = translateEphemeralActive(trimmed, contextEl);
        if (activeSearch) return replaceTrimmed(raw, trimmed, activeSearch);
      } else if (firstUpper === 'P') {
        const mImpCatP = trimmed.match(RE_IMPORT_CATEGORY_COUNT);
        if (mImpCatP) return replaceTrimmed(raw, trimmed, IMPORT_CATEGORY_MAP[mImpCatP[1]] + '（' + mImpCatP[2] + '）');
        const mPlaySpd = trimmed.match(RE_PLAYBACK_SPEED);
        if (mPlaySpd) return replaceTrimmed(raw, trimmed, '播放速度 ' + mPlaySpd[1].trim());
        const mPointFile = trimmed.match(RE_POINT_AT_FILE_HTTPS);
        if (mPointFile) {
          return replaceTrimmed(
            raw,
            trimmed,
            '指定任意 HTTPS 服务器上的 ' + mPointFile[1].trim() + ' 文件，或包含该文件的 Git 远程仓库。'
          );
        }
        const mPurchaseIn = trimmed.match(RE_PURCHASE_IN_APP);
        if (mPurchaseIn) return replaceTrimmed(raw, trimmed, '在 ' + mPurchaseIn[1].trim() + ' 中购买');
        const mPluginsEnv = trimmed.match(RE_PLUGINS_ENV);
        if (mPluginsEnv) {
          const envRaw = mPluginsEnv[1].trim();
          const envZh = lookupRawDict(envRaw) || envRaw;
          return replaceTrimmed(raw, trimmed, '插件运行环境：' + envZh + (mPluginsEnv[2] ? '（离线）' : ''));
        }
        const mProceedPlan = trimmed.match(RE_PROCEED_PLAN_COMMENTS);
        if (mProceedPlan) {
          return replaceTrimmed(raw, trimmed, '继续执行实施计划并附带 ' + mProceedPlan[1] + ' 条评论');
        }
        const mPermDel = trimmed.match(RE_PERM_DELETE);
        if (mPermDel) {
          return replaceTrimmed(raw, trimmed, '永久删除 ' + mPermDel[1] + ' 及 ' + mPermDel[2] + ' 个进行中的会话。');
        }
        const mPermDelOnly = trimmed.match(RE_PERM_DELETE_ONLY);
        if (mPermDelOnly && !/\bincluding\b/i.test(mPermDelOnly[1])) {
          return replaceTrimmed(raw, trimmed, '永久删除“' + mPermDelOnly[1].trim() + '”。');
        }
        const mPluginPill = trimmed.match(RE_PLUGIN_PILL);
        if (mPluginPill && contextEl && contextEl.closest && contextEl.closest('[data-testid="credential-plugin-pill"]')) {
          return replaceTrimmed(raw, trimmed, '插件：' + mPluginPill[1].trim());
        }
      } else if (firstUpper === 'W' || firstUpper === 'M') {
        if (firstUpper === 'M') {
          const mImpCatM = trimmed.match(RE_IMPORT_CATEGORY_COUNT);
          if (mImpCatM) return replaceTrimmed(raw, trimmed, IMPORT_CATEGORY_MAP[mImpCatM[1]] + '（' + mImpCatM[2] + '）');
          const mMktLbl = trimmed.match(RE_MARKETPLACE_LABEL);
          if (mMktLbl) return replaceTrimmed(raw, trimmed, '插件市场：' + mMktLbl[1].trim());
          const mModGroup = trimmed.match(RE_MODELS_WITHIN_GROUP);
          if (mModGroup) return replaceTrimmed(raw, trimmed, '此分组中的模型：' + mModGroup[1].trim());
          const mModelsFor = trimmed.match(RE_MODELS_FOR);
          if (mModelsFor) return replaceTrimmed(raw, trimmed, formatGuidedModeLabelZh(mModelsFor[1]) + ' 可选模型');
          const mMoveGrp = trimmed.match(RE_MOVE_TO_GROUP_NAMED);
          if (mMoveGrp) return replaceTrimmed(raw, trimmed, '移至分组：' + mMoveGrp[1].trim());
          const mManageApp = trimmed.match(RE_MANAGE_APP_SETTINGS);
          if (mManageApp) return replaceTrimmed(raw, trimmed, '管理 ' + mManageApp[1].trim() + ' 的应用设置。');
          const mMaxAttach = trimmed.match(RE_MAX_ATTACHMENTS_REACHED);
          if (mMaxAttach) return replaceTrimmed(raw, trimmed, '已达到 ' + mMaxAttach[1] + ' 个附件上限');
        }
        const mNamed = trimmed.match(RE_NAMED_LIMIT_RESETS);
        if (mNamed) {
          const pZh = NAMED_PERIOD_MAP[mNamed[1].toLowerCase()] || mNamed[1];
          return replaceTrimmed(raw, trimmed, pZh + '限额，' + formatCompactDurationZh(mNamed[2]) + '后重置');
        }
        if (firstUpper === 'W') {
          const mWildcardHost = trimmed.match(RE_WILDCARD_HOST_UNSUPPORTED);
          if (mWildcardHost) {
            return replaceTrimmed(
              raw,
              trimmed,
              '不支持通配符主机“' + mWildcardHost[1] + '”。请输入确切的 DNS 主机名（例如 api.example.com）。'
            );
          }
          const mWaitingOn = trimmed.match(RE_SWARM_WAITING_ON);
          if (mWaitingOn) return replaceTrimmed(raw, trimmed, '等待 ' + mWaitingOn[1]);
          const mWorkingFor = trimmed.match(RE_SWARM_WORKING_FOR);
          if (mWorkingFor) return replaceTrimmed(raw, trimmed, '正在为 ' + mWorkingFor[1] + ' 工作');
          const mWorkedUpd = trimmed.match(RE_WORKED_FOR_UPDATES);
          if (mWorkedUpd) {
            return replaceTrimmed(raw, trimmed, '已工作 ' + mWorkedUpd[1].trim() + ' · ' + mWorkedUpd[2] + ' 条进展');
          }
          const mWorked = trimmed.match(RE_WORKED_FOR);
          if (mWorked) return replaceTrimmed(raw, trimmed, '已工作 ' + mWorked[1]);
        }
      } else if (firstUpper === 'T') {
        const mImpCatT = trimmed.match(RE_IMPORT_CATEGORY_COUNT);
        if (mImpCatT) return replaceTrimmed(raw, trimmed, IMPORT_CATEGORY_MAP[mImpCatT[1]] + '（' + mImpCatT[2] + '）');
        const mManagedAuto = trimmed.match(RE_MANAGED_BY_AUTOMATION);
        if (mManagedAuto) {
          const objZh = mManagedAuto[1].toLowerCase() === 'workspace' ? '工作区' : '项目';
          return replaceTrimmed(
            raw,
            trimmed,
            '此' + objZh + '由自动化任务“' + mManagedAuto[2].trim() + '”管理，只能通过删除该自动化任务来删除。'
          );
        }
        const mCostInline = trimmed.match(RE_COST_INLINE_SUMMARY);
        if (mCostInline) {
          return replaceTrimmed(
            raw,
            trimmed,
            (mCostInline[1] === 'Turn' ? '本轮：' : '总计：') + mCostInline[2] + (mCostInline[3] ? ' ' + mCostInline[3] : '')
          );
        }
        const mCostSecT = trimmed.match(RE_COST_SECTION_HEADER);
        if (mCostSecT) return replaceTrimmed(raw, trimmed, '本轮（' + mCostSecT[2] + '）');
        const mEffortFor = trimmed.match(RE_THINKING_EFFORT_FOR);
        if (mEffortFor) return replaceTrimmed(raw, trimmed, mEffortFor[1].trim() + ' 的思考力度');
        const mTakeCtrl = trimmed.match(RE_TAKE_CONTROL_OF);
        if (mTakeCtrl) return replaceTrimmed(raw, trimmed, '接管控制：' + mTakeCtrl[1].trim());
        const mFileExceed = trimmed.match(RE_FILE_EXCEEDS_UPLOAD);
        if (mFileExceed) return replaceTrimmed(raw, trimmed, '此文件超出 ' + mFileExceed[1].trim() + ' 上传限制。');
        const mFolderFiles = trimmed.match(RE_FOLDER_EXCEEDS_FILES);
        if (mFolderFiles) {
          return replaceTrimmed(raw, trimmed, '文件夹“' + mFolderFiles[1] + '”超出 ' + mFolderFiles[2] + ' 个文件的上传上限。');
        }
        const mFolderSize = trimmed.match(RE_FOLDER_EXCEEDS_SIZE);
        if (mFolderSize) {
          return replaceTrimmed(raw, trimmed, '文件夹“' + mFolderSize[1] + '”超出 ' + mFolderSize[2].trim() + ' 上传限制。');
        }
        const mFolderDepth = trimmed.match(RE_FOLDER_NESTED_DEEPER);
        if (mFolderDepth) {
          return replaceTrimmed(raw, trimmed, '文件夹“' + mFolderDepth[1] + '”的嵌套层级超过 ' + mFolderDepth[2] + ' 层。');
        }
        const mHookTools = trimmed.match(RE_HOOK_TOOLS_LIST);
        if (
          mHookTools &&
          contextEl &&
          contextEl.closest &&
          contextEl.closest('[data-testid="customization-hooks-badge"], [data-testid="plugin-hooks-caution-list"]')
        ) {
          return replaceTrimmed(raw, trimmed, '工具：' + mHookTools[1].trim());
        }
        const mThought = trimmed.match(RE_THOUGHT_FOR);
        if (mThought) return replaceTrimmed(raw, trimmed, '已思考 ' + mThought[1]);
        const mThinking = trimmed.match(RE_THINKING_FOR);
        if (mThinking) return replaceTrimmed(raw, trimmed, '正在思考 ' + mThinking[1] + (mThinking[2] || ''));
        const mSwarmTo = trimmed.match(RE_SWARM_TO);
        if (mSwarmTo && (isSwarmFrame || mSwarmTo[1].startsWith('@'))) {
          return replaceTrimmed(raw, trimmed, '发给 ' + mSwarmTo[1]);
        }
        const mDelRec = trimmed.match(RE_DELETE_RECORDINGS_CONFIRM);
        if (mDelRec) {
          return replaceTrimmed(raw, trimmed, '这将从您的设备中删除 ' + mDelRec[1] + ' 条通话录音（' + mDelRec[2] + '），此操作无法撤销。');
        }
        const mTrustFolders = trimmed.match(RE_TRUST_FOLDERS_IN);
        if (mTrustFolders) {
          return replaceTrimmed(raw, trimmed, '信任 ' + mTrustFolders[1].trim() + ' 中的文件夹？');
        }
        const mTrustedThru = trimmed.match(RE_TRUSTED_THROUGH);
        if (mTrustedThru) {
          return replaceTrimmed(raw, trimmed, '通过 ' + mTrustedThru[1].trim() + ' 继承信任');
        }
        const mQuotaT = translateQuotaExhaustedZh(trimmed);
        if (mQuotaT) return replaceTrimmed(raw, trimmed, mQuotaT);
      } else if (firstUpper === 'F') {
        const mFgIn = trimmed.match(RE_FOREGROUND_ACTION_IN);
        if (mFgIn) return replaceTrimmed(raw, trimmed, mFgIn[1].trim() + ' 中的前台操作');
        const mFoundComp = trimmed.match(RE_FOUND_ON_COMPUTER);
        if (mFoundComp) {
          return replaceTrimmed(raw, trimmed, '在本机检测到 ' + mFoundComp[1].trim() + '。');
        }
        const mSwarmFrom = trimmed.match(RE_SWARM_FROM);
        if (mSwarmFrom && (isSwarmFrame || mSwarmFrom[1].startsWith('@'))) {
          return replaceTrimmed(raw, trimmed, '来自 ' + mSwarmFrom[1]);
        }
      } else if (firstUpper === 'H') {
        const mHdrPos = trimmed.match(RE_HEADER_POS_FIELD);
        if (mHdrPos) {
          return replaceTrimmed(raw, trimmed, '标头 ' + mHdrPos[1] + (mHdrPos[2].toLowerCase() === 'name' ? ' 名称' : ' 值'));
        }
      } else if (firstUpper === 'I') {
        const mImgAlt = trimmed.match(RE_MEDIA_ALT_PREFIX);
        if (mImgAlt) return replaceTrimmed(raw, trimmed, '图片：“' + mImgAlt[2] + '”');
        const mImpFromApp = trimmed.match(RE_IMPORT_FROM_APP);
        if (mImpFromApp) return replaceTrimmed(raw, trimmed, '从 ' + mImpFromApp[1].trim() + ' 导入');
        const mImpItemsShort = trimmed.match(RE_IMPORTED_N_ITEMS_SHORT);
        if (mImpItemsShort) return replaceTrimmed(raw, trimmed, '已导入 ' + mImpItemsShort[1] + ' 项内容。');
        const mInRate = trimmed.match(RE_RATE_PER_1M_TOKENS);
        if (mInRate) return replaceTrimmed(raw, trimmed, '输入：' + mInRate[2].trim() + ' / 1M tokens');
        const mIncBund = trimmed.match(RE_INCLUDE_PLUGIN_BUNDLE);
        if (mIncBund) return replaceTrimmed(raw, trimmed, '在组合包中包含 ' + mIncBund[1].trim());
        const mImpCookEmpty = trimmed.match(RE_IMPORTED_COOKIES_SITE_EMPTY);
        if (mImpCookEmpty) {
          const prof = mImpCookEmpty[3] ? '（' + mImpCookEmpty[3].trim() + '）' : ' ';
          return replaceTrimmed(
            raw,
            trimmed,
            '已从 Chrome' + prof + '为 ' + mImpCookEmpty[2].trim() + ' 导入 ' + mImpCookEmpty[1] + ' 条 Cookie；未在 Chrome 中找到 ' + mImpCookEmpty[4].trim() + ' 的 Cookie。'
          );
        }
        const mImpCookFail = trimmed.match(RE_IMPORTED_COOKIES_FAILED_SITES);
        if (mImpCookFail) {
          return replaceTrimmed(
            raw,
            trimmed,
            '已为 ' + mImpCookFail[2] + ' 个网站导入 ' + mImpCookFail[1] + ' 条 Cookie；无法导入 ' + mImpCookFail[3].trim() + '。'
          );
        }
        const mImpCookRel = trimmed.match(RE_IMPORTED_COOKIES_RELOADED);
        if (mImpCookRel) {
          const prof = mImpCookRel[2] ? '（' + mImpCookRel[2].trim() + '）' : ' ';
          return replaceTrimmed(
            raw,
            trimmed,
            '已从 Chrome' + prof + '导入 ' + mImpCookRel[1] + ' 条 Cookie 并重新加载 ' + mImpCookRel[3].trim() + '。'
          );
        }
        const mImpCookSite = trimmed.match(RE_IMPORTED_COOKIES_FOR_SITE);
        if (mImpCookSite) {
          const prof = mImpCookSite[3] ? '（' + mImpCookSite[3].trim() + '）' : ' ';
          return replaceTrimmed(
            raw,
            trimmed,
            '已从 Chrome' + prof + '为 ' + mImpCookSite[2].trim() + ' 导入 ' + mImpCookSite[1] + ' 条 Cookie。'
          );
        }
        const mImpCookChrome = trimmed.match(RE_IMPORTED_COOKIES_FROM_CHROME);
        if (mImpCookChrome) {
          const prof = mImpCookChrome[2] ? '（' + mImpCookChrome[2].trim() + '）' : ' ';
          return replaceTrimmed(raw, trimmed, '已从 Chrome' + prof + '导入 ' + mImpCookChrome[1] + ' 条 Cookie。');
        }
        const mImpCookOnly = trimmed.match(RE_IMPORTED_COOKIES_ONLY);
        if (mImpCookOnly) return replaceTrimmed(raw, trimmed, '已导入 ' + mImpCookOnly[1] + ' 条 Cookie。');
        const mImpDone = trimmed.match(RE_IMPORTED_N_ITEMS);
        if (mImpDone) {
          return replaceTrimmed(raw, trimmed, '已将 ' + mImpDone[1] + ' 项内容导入 Antigravity。');
        }
      } else if (firstUpper === 'N') {
        const mNewSurfWs = trimmed.match(RE_NEW_SURFACE_WORKSPACE);
        if (mNewSurfWs) return replaceTrimmed(raw, trimmed, '新建' + (mNewSurfWs[1] === 'Cloud' ? '云端' : '远程') + '工作区');
        const mNewVer = trimmed.match(RE_NEW_VERSION);
        if (mNewVer) return replaceTrimmed(raw, trimmed, '新版本 ' + mNewVer[1].trim());
        const mNoConn = trimmed.match(RE_NO_CONNECTORS_MATCH);
        if (mNoConn) {
          return replaceTrimmed(raw, trimmed, '没有匹配“' + mNoConn[1] + '”的连接器');
        }
        const mNoSrvPort = trimmed.match(RE_NO_SERVER_PORT);
        if (mNoSrvPort) {
          const surfZh = mNoSrvPort[2].toLowerCase() === 'cloud' ? '云端' : '远程';
          return replaceTrimmed(
            raw,
            trimmed,
            surfZh + '工作区内的 ' + mNoSrvPort[1] + ' 端口当前没有服务在监听。请先启动服务（或让智能体启动），然后重试。'
          );
        }
        const mNeverAllow = trimmed.match(RE_NEVER_ALLOW_APP);
        if (
          mNeverAllow &&
          contextEl &&
          contextEl.closest &&
          contextEl.closest('[data-testid="computer-app-policy-retry"], [data-testid="computer-app-policies"]')
        ) {
          return replaceTrimmed(raw, trimmed, '永不允许 ' + mNeverAllow[1].trim());
        }
      } else if (firstUpper === 'O') {
        const mOpenHyper = trimmed.match(RE_OPEN_TERMINAL_HYPERLINK);
        if (mOpenHyper) {
          return replaceTrimmed(
            raw,
            trimmed,
            '要打开 ' + mOpenHyper[1].trim() + ' 吗？\n\n终端超链接可能会指向与显示文本不同的地址。'
          );
        }
        const mOutRate = trimmed.match(RE_RATE_PER_1M_TOKENS);
        if (mOutRate) return replaceTrimmed(raw, trimmed, '输出：' + mOutRate[2].trim() + ' / 1M tokens');
        const mOpenAuto = trimmed.match(RE_OPEN_AUTOMATION_DETAILS);
        if (mOpenAuto) return replaceTrimmed(raw, trimmed, '打开自动化任务“' + mOpenAuto[1].trim() + '”详情');
        const mOpenSub = trimmed.match(RE_OPEN_SUBAGENT);
        if (mOpenSub) return replaceTrimmed(raw, trimmed, '打开子智能体：' + mOpenSub[1].trim());
        const mOpenHandle = trimmed.match(RE_SWARM_OPEN_HANDLE);
        if (mOpenHandle) return replaceTrimmed(raw, trimmed, '打开 ' + mOpenHandle[1]);
        const mOpenWs = trimmed.match(RE_OPEN_IN_WORKSPACE);
        if (
          mOpenWs &&
          contextEl &&
          contextEl.closest &&
          contextEl.closest('[data-testid="preview-banner-switch-to-workspace"], [data-testid="browser-pane"]')
        ) {
          const wsRaw = mOpenWs[1].trim();
          const wsZh = wsRaw === 'Workspace' ? '工作区' : lookupRawDict(wsRaw) || wsRaw;
          return replaceTrimmed(raw, trimmed, '在 ' + wsZh + ' 中打开');
        }
        const mOpenPanel = trimmed.match(RE_OPEN_NAMED_PANEL);
        if (mOpenPanel && contextEl && contextEl.closest && contextEl.closest('button')) {
          return replaceTrimmed(raw, trimmed, '打开 ' + mOpenPanel[1].trim() + ' 面板');
        }
      } else if (firstUpper === 'G') {
        const mCostSecG = trimmed.match(RE_COST_SECTION_HEADER);
        if (mCostSecG) return replaceTrimmed(raw, trimmed, '总计（' + mCostSecG[2] + '）');
        const mGoBoard = trimmed.match(RE_SWARM_GOTO_SEQ);
        if (mGoBoard) return replaceTrimmed(raw, trimmed, '跳转到看板中的 #' + mGoBoard[1]);
      } else if (firstUpper === 'E' || firstUpper === 'R' || firstUpper === 'L') {
        if (firstUpper === 'E') {
          const mEnvId = trimmed.match(RE_ENVIRONMENT_ID);
          if (mEnvId) return replaceTrimmed(raw, trimmed, '环境：' + mEnvId[1].trim());
          const mExpIn = trimmed.match(RE_EXPIRES_IN);
          if (mExpIn) {
            const durZh = formatExpiryDurationZh(mExpIn[1]);
            return replaceTrimmed(raw, trimmed, '将于 ' + durZh + (RE_HAS_CJK.test(durZh.slice(-1)) ? '后过期' : ' 后过期'));
          }
          const mExportPct = trimmed.match(RE_SWARM_EXPORTING_PCT);
          if (mExportPct) return replaceTrimmed(raw, trimmed, '正在导出 ' + mExportPct[1] + '%');
          const mOauthField = trimmed.match(RE_OAUTH_ENTER_FIELD);
          if (mOauthField) return replaceTrimmed(raw, trimmed, '请输入您的 ' + mOauthField[1].trim() + ' 以继续 OAuth 登录。');
        }
        if (firstUpper === 'L') {
          const mLoadedHost = trimmed.match(RE_LOADED_MEDIA_FROM_HOST);
          if (mLoadedHost) {
            const kindZh = { image: '图片', video: '视频', audio: '音频' }[mLoadedHost[1].toLowerCase()];
            return replaceTrimmed(raw, trimmed, '已从 ' + mLoadedHost[2].trim() + ' 加载' + kindZh);
          }
          const mLoadMachPerms = trimmed.match(RE_LOADING_MACHINE_PERMS);
          if (mLoadMachPerms) return replaceTrimmed(raw, trimmed, '正在加载“' + mLoadMachPerms[1].trim() + '”的权限…');
          const mLoadEarlier = trimmed.match(RE_SWARM_LOADING_EARLIER_POSTS);
          if (mLoadEarlier) return replaceTrimmed(raw, trimmed, '正在加载更早的发言…（还有 ' + mLoadEarlier[1] + ' 条更早）');
        }
        if (firstUpper === 'R') {
          const mImpCatR = trimmed.match(RE_IMPORT_CATEGORY_COUNT);
          if (mImpCatR) return replaceTrimmed(raw, trimmed, IMPORT_CATEGORY_MAP[mImpCatR[1]] + '（' + mImpCatR[2] + '）');
          const mRunAutoFail = trimmed.match(RE_RUN_OF_AUTOMATION_FAILED);
          if (mRunAutoFail) return replaceTrimmed(raw, trimmed, '“' + mRunAutoFail[1] + '”运行失败。');
          const mRemActive = trimmed.match(RE_REMOTE_ACTIVE_COUNT);
          if (mRemActive) return replaceTrimmed(raw, trimmed, '远程设备活跃 (' + mRemActive[1] + ')');
          const mRemPlugBlk = trimmed.match(RE_REMAINING_PLUGINS_BLOCKED_REASON);
          if (mRemPlugBlk) {
            return replaceTrimmed(raw, trimmed, '此组合包中的其余插件均已被组织策略阻止：' + mRemPlugBlk[1].trim());
          }
          const mRemHdr = trimmed.match(RE_REMOVE_HEADER_POS);
          if (mRemHdr) return replaceTrimmed(raw, trimmed, '移除标头 ' + mRemHdr[1]);
          const mRemWithUpd = trimmed.match(RE_REMOVED_WITH_UPDATE_IN);
          if (mRemWithUpd) return replaceTrimmed(raw, trimmed, '已随组合包 ' + mRemWithUpd[1].trim() + ' 更新移除');
          const mResEnv = trimmed.match(RE_RESUME_ENV_LOAD);
          if (mResEnv) {
            return replaceTrimmed(
              raw,
              trimmed,
              (mResEnv[1] === 'Resuming' ? '正在恢复环境以加载 ' : '恢复环境以加载 ') + mResEnv[2].trim()
            );
          }
          const mRetryLoad = trimmed.match(RE_RETRY_LOADING_ITEM);
          if (mRetryLoad) return replaceTrimmed(raw, trimmed, '重试加载 ' + mRetryLoad[1].trim());
          const mRetryUpd = trimmed.match(RE_RETRY_UPDATING_NAME);
          if (mRetryUpd) return replaceTrimmed(raw, trimmed, '重试更新“' + mRetryUpd[1].trim() + '”');
          const mRevSetup = trimmed.match(RE_REVIEW_SETUP_FOR);
          if (mRevSetup) return replaceTrimmed(raw, trimmed, '检查“' + mRevSetup[1].trim() + '”的设置');
          const mReorderMsg = trimmed.match(RE_REORDER_MSG);
          if (mReorderMsg) {
            return replaceTrimmed(raw, trimmed, '调整顺序：' + mReorderMsg[1].trim());
          }
          const mBankRedeem = trimmed.match(RE_BANKED_REDEEMED);
          if (mBankRedeem) {
            const rLabel = mBankRedeem[1].trim();
            const rCov = mBankRedeem[2].trim();
            const rLabelZh = lookupRawDict(rLabel) || rLabel;
            const rCovZh = lookupRawDict(rCov) || rCov;
            return replaceTrimmed(raw, trimmed, '已兑换 ' + rLabelZh + '！' + rCovZh + ' 已恢复至 100%。');
          }
          const mReviewComments = trimmed.match(RE_REVIEW_N_COMMENTS);
          if (mReviewComments) {
            return replaceTrimmed(raw, trimmed, '查看 ' + mReviewComments[1] + ' 条评论');
          }
          const mRenderFile = trimmed.match(RE_SWARM_RENDERING_FILE);
          if (mRenderFile) return replaceTrimmed(raw, trimmed, '正在渲染 ' + mRenderFile[1] + '…');
          const mRemProj = trimmed.match(RE_SURFACE_PROJECT_BRANCH);
          if (mRemProj) {
            return replaceTrimmed(raw, trimmed, (mRemProj[1] === 'Cloud' ? '云端' : '远程') + '项目 (' + mRemProj[2].trim() + ')');
          }
          const mReplCred = trimmed.match(RE_REPLACE_CRED_TITLE);
          if (mReplCred) {
            const kindZh = mReplCred[1].toLowerCase() === 'secret' ? '密钥' : '环境变量';
            return replaceTrimmed(raw, trimmed, '替换' + kindZh + '：' + mReplCred[2].trim());
          }
          const mRelaunchFor = trimmed.match(RE_RELAUNCH_FOR);
          if (
            mRelaunchFor &&
            contextEl &&
            contextEl.closest &&
            contextEl.closest('[data-testid="computer-permissions-relaunch-hint"]')
          ) {
            return replaceTrimmed(raw, trimmed, '为 ' + mRelaunchFor[2].trim() + ' 重新启动 ' + mRelaunchFor[1].trim());
          }
          const mRemRecent = trimmed.match(RE_REMOVE_FROM_RECENT);
          if (mRemRecent) {
            return replaceTrimmed(raw, trimmed, '从最近记录移除 ' + mRemRecent[1].trim());
          }
          const mResets = trimmed.match(RE_RESETS_IN);
          if (mResets) {
            return replaceTrimmed(raw, trimmed, formatCompactDurationZh(mResets[1]) + '后重置');
          }
        }
        if (RE_EPHEMERAL_SUMMARY.test(trimmed)) {
          const translatedSummary = trimmed
            .split(/,\s*/)
            .map((part) => translateEphemeralClause(part))
            .join('、');
          return replaceTrimmed(raw, trimmed, translatedSummary);
        }
        const activeEphemeral = translateEphemeralActive(trimmed, contextEl);
        if (activeEphemeral) {
          return replaceTrimmed(raw, trimmed, activeEphemeral);
        }
        if (firstUpper === 'R') {
          const mRunFor = trimmed.match(RE_RUNNING_FOR);
          if (mRunFor) {
            return replaceTrimmed(raw, trimmed, '已运行 ' + mRunFor[1]);
          }
          if (!isInHeaderOrBreadcrumb(contextEl)) {
            const mRunCmd = trimmed.match(RE_RUNNING_CMD);
            if (mRunCmd) return replaceTrimmed(raw, trimmed, '正在运行 ' + mRunCmd[1]);
          }
        }
      } else if (firstUpper === 'D') {
        const mDetSetup = trimmed.match(RE_DETECTED_SETUP_FOR_PRODUCT);
        if (mDetSetup) return replaceTrimmed(raw, trimmed, '检测到可添加到 ' + mDetSetup[1].trim() + ' 的配置');
        const mDispLangAuto = trimmed.match(RE_DISPLAY_LANG_AUTO_SET);
        if (mDispLangAuto) {
          return replaceTrimmed(raw, trimmed, '已根据您的系统设置将显示语言自动设为“' + mDispLangAuto[1].trim() + '”。');
        }
        const mDelInApp = trimmed.match(RE_DELETE_IN_APP);
        if (mDelInApp) return replaceTrimmed(raw, trimmed, '在 ' + mDelInApp[1].trim() + ' 中删除');
        const mDirectLimits = trimmed.match(RE_DIRECT_UPLOAD_LIMITS);
        if (mDirectLimits) {
          return replaceTrimmed(
            raw,
            trimmed,
            '直接上传限制：每条消息最多 ' + mDirectLimits[1] + ' 个文件且总计 ' + mDirectLimits[2].trim() + '，或每个文件夹最多 ' + mDirectLimits[3] + ' 个文件。'
          );
        }
        const mDeclineInv = trimmed.match(RE_INVITE_ACTION_TO);
        if (mDeclineInv) {
          return replaceTrimmed(raw, trimmed, '拒绝对 ' + mDeclineInv[2].trim() + ' 的邀请');
        }
        const mDeclinedInv = trimmed.match(RE_DECLINED_INVITE_TO);
        if (mDeclinedInv) {
          return replaceTrimmed(raw, trimmed, '已拒绝对 ' + mDeclinedInv[1].trim() + ' 的邀请');
        }
        const mDelEnt = trimmed.match(RE_DELETE_ENTITY);
        if (mDelEnt) {
          const entMap = { project: '项目', workspace: '工作区', group: '分组', conversation: '对话' };
          return replaceTrimmed(raw, trimmed, '删除' + (entMap[mDelEnt[1].toLowerCase()] || mDelEnt[1]));
        }
        const mNamedD = trimmed.match(RE_NAMED_LIMIT_RESETS);
        if (mNamedD) {
          const pZh = NAMED_PERIOD_MAP[mNamedD[1].toLowerCase()] || mNamedD[1];
          return replaceTrimmed(raw, trimmed, pZh + '限额，' + formatCompactDurationZh(mNamedD[2]) + '后重置');
        }
        const mDelRecs = trimmed.match(RE_DELETED_RECORDINGS);
        if (mDelRecs) {
          return replaceTrimmed(raw, trimmed, '已删除 ' + mDelRecs[1] + ' 条录音 (' + mDelRecs[2] + ')');
        }
        const mDlFile = trimmed.match(RE_SWARM_DOWNLOAD_FILE);
        if (mDlFile) {
          return replaceTrimmed(raw, trimmed, '下载 ' + mDlFile[1]);
        }
      } else if (firstUpper === 'V') {
        const mVidAlt = trimmed.match(RE_MEDIA_ALT_PREFIX);
        if (mVidAlt) return replaceTrimmed(raw, trimmed, '视频：“' + mVidAlt[2] + '”');
        const mViewComm = trimmed.match(RE_VIEW_N_COMMENTS);
        if (mViewComm) {
          return replaceTrimmed(raw, trimmed, (mViewComm[1] ? '查看全部 ' : '查看 ') + mViewComm[2] + ' 条评论');
        }
        const mVerTxt = trimmed.match(RE_ARIA_VERSION);
        if (mVerTxt) {
          return replaceTrimmed(raw, trimmed, '版本 ' + mVerTxt[1].trim());
        }
        const mVerBy = trimmed.match(RE_VERIFIED_BY);
        if (mVerBy && contextEl && contextEl.closest && contextEl.closest('[data-testid="computer-confirmation-card"]')) {
          return replaceTrimmed(raw, trimmed, '已由 ' + mVerBy[1].trim() + ' 核验');
        }
      } else if (firstUpper === 'U') {
        const mUpToMax = trimmed.match(RE_UP_TO_MAX_CHARS_LANG);
        if (mUpToMax) {
          return replaceTrimmed(
            raw,
            trimmed,
            '最多 ' + mUpToMax[1] + ' 个字符（例如，荷兰语 (Nederlands) 或简洁的正式日语）。'
          );
        }
        const mUnableImg = trimmed.match(RE_UNABLE_LOAD_IMAGE);
        if (mUnableImg) return replaceTrimmed(raw, trimmed, '无法加载图片：' + mUnableImg[1].trim());
        const mUnpairDev = trimmed.match(RE_UNPAIR_DEVICE_ID);
        if (mUnpairDev) {
          return replaceTrimmed(raw, trimmed, '取消配对 ' + mUnpairDev[1].trim() + ' (' + mUnpairDev[2].trim() + ')');
        }
        const mUpdAllPlug = trimmed.match(RE_UPDATE_ALL_PLUGINS);
        if (mUpdAllPlug) return replaceTrimmed(raw, trimmed, '更新全部 ' + mUpdAllPlug[1] + ' 个插件');
        const mUpdOfFail = trimmed.match(RE_UPDATED_OF_FAILED);
        if (mUpdOfFail) {
          return replaceTrimmed(
            raw,
            trimmed,
            '已更新 ' + mUpdOfFail[1] + ' / ' + mUpdOfFail[2] + ' 个，' + mUpdOfFail[3] + ' 个失败：' + mUpdOfFail[4].trim()
          );
        }
        const mUpdPlugPark = trimmed.match(RE_UPDATED_PLUGINS_PARKED);
        if (mUpdPlugPark) {
          return replaceTrimmed(raw, trimmed, '已更新 ' + mUpdPlugPark[1] + ' 个插件；' + mUpdPlugPark[2] + ' 个已暂停待审查更改');
        }
        const mUpdNPlug = trimmed.match(RE_UPDATED_N_PLUGINS);
        if (mUpdNPlug) return replaceTrimmed(raw, trimmed, '已更新 ' + mUpdNPlug[1] + ' 个插件');
        const mUpdSitesEmpty = trimmed.match(RE_UPDATED_SITES_NO_COOKIES);
        if (mUpdSitesEmpty) {
          return replaceTrimmed(
            raw,
            trimmed,
            '已更新 ' + mUpdSitesEmpty[1] + ' 个网站；未在 Chrome 中找到 ' + mUpdSitesEmpty[2].trim() + ' 的 Cookie。'
          );
        }
        const mUpdSitesFail = trimmed.match(RE_UPDATED_SITES_FAILED);
        if (mUpdSitesFail) {
          return replaceTrimmed(
            raw,
            trimmed,
            '已更新 ' + mUpdSitesFail[1] + ' 个网站；无法导入 ' + mUpdSitesFail[2].trim() + '。'
          );
        }
        const mUpdNSites = trimmed.match(RE_UPDATED_N_SITES);
        if (mUpdNSites) return replaceTrimmed(raw, trimmed, '已更新 ' + mUpdNSites[1] + ' 个网站。');
        const mUpdNamePaused = trimmed.match(RE_UPDATED_NAME_PAUSED);
        if (mUpdNamePaused) return replaceTrimmed(raw, trimmed, '已更新“' + mUpdNamePaused[1].trim() + '”；已暂停待审查更改');
        const mUpdNameVer = trimmed.match(RE_UPDATED_NAME_TO_VER);
        if (mUpdNameVer) {
          return replaceTrimmed(raw, trimmed, '已将“' + mUpdNameVer[1].trim() + '”更新至 ' + mUpdNameVer[2].trim());
        }
        const mUpdInBund = trimmed.match(RE_UPDATED_IN_BUNDLE);
        if (mUpdInBund) return replaceTrimmed(raw, trimmed, '已在组合包 ' + mUpdInBund[1].trim() + ' 中更新');
        const mUpdWithBund = trimmed.match(RE_UPDATED_WITH_BUNDLE);
        if (mUpdWithBund) return replaceTrimmed(raw, trimmed, '已随组合包 ' + mUpdWithBund[1].trim() + ' 一同更新');
        const mUsingCompAppsThink = trimmed.match(RE_USING_COMP_APPS_THINKING);
        if (mUsingCompAppsThink) {
          return replaceTrimmed(
            raw,
            trimmed,
            '正在操控桌面 · ' +
              mUsingCompAppsThink[1].trim() +
              ' · 思考中' +
              (mUsingCompAppsThink[2] ? ' (' + mUsingCompAppsThink[2] + 's)' : '') +
              '…'
          );
        }
        const mUsingCompThinkSec = trimmed.match(RE_USING_COMP_THINKING_SEC);
        if (mUsingCompThinkSec) {
          return replaceTrimmed(raw, trimmed, '正在操控桌面 · 思考中 (' + mUsingCompThinkSec[1] + 's)…');
        }
        const mUsingCompAppsIntent = trimmed.match(RE_USING_COMP_APPS_INTENT);
        if (mUsingCompAppsIntent) {
          return replaceTrimmed(
            raw,
            trimmed,
            '正在操控桌面 · ' + mUsingCompAppsIntent[1].trim() + ' · ' + mUsingCompAppsIntent[2].trim()
          );
        }
        const mUsingCompTail = trimmed.match(RE_USING_COMP_TAIL);
        if (mUsingCompTail) return replaceTrimmed(raw, trimmed, '正在操控桌面 · ' + mUsingCompTail[1].trim());
        const mUsingCompSec = trimmed.match(RE_USING_COMP_SEC);
        if (mUsingCompSec) return replaceTrimmed(raw, trimmed, '正在操控桌面 (' + mUsingCompSec[1] + 's)');
        const mUntilTomorrow = trimmed.match(RE_UNTIL_TOMORROW);
        if (mUntilTomorrow) {
          return replaceTrimmed(raw, trimmed, '推迟至明天 ' + mUntilTomorrow[1].trim() + '。');
        }
        const mUpNext = trimmed.match(RE_SWARM_UP_NEXT);
        if (mUpNext) {
          return replaceTrimmed(raw, trimmed, '接下来 · ' + mUpNext[1].trim());
        }
        const mUpd = trimmed.match(RE_UPDATED_AT);
        if (mUpd) {
          return replaceTrimmed(raw, trimmed, formatUpdatedAtZh(mUpd[1], mUpd[2]));
        }
        const mUploadLocal = trimmed.match(RE_UPLOAD_ALL_LOCAL);
        if (mUploadLocal) {
          return replaceTrimmed(raw, trimmed, '上传全部本地技能 (' + mUploadLocal[1] + ')');
        }
        const mUseBanked = trimmed.match(RE_USE_BANKED_RESET_LEFT);
        if (mUseBanked) {
          return replaceTrimmed(raw, trimmed, '使用储存重置（剩余 ' + mUseBanked[1] + ' 次）');
        }
        const mUntrustPath = trimmed.match(RE_UNTRUST_PATH);
        if (mUntrustPath && contextEl && contextEl.closest && contextEl.closest('[data-testid="folder-untrust-btn"]')) {
          return replaceTrimmed(raw, trimmed, '取消信任 ' + mUntrustPath[1].trim());
        }
      } else if (firstUpper === 'Z') {
        const mZoomFit = trimmed.match(RE_ZOOM_RESET_FIT);
        if (mZoomFit) return replaceTrimmed(raw, trimmed, '缩放 ' + mZoomFit[1] + '，重置为适应窗口');
        const mZip = trimmed.match(RE_ZIPPING_FOLDER);
        if (mZip) {
          return replaceTrimmed(raw, trimmed, '正在打包 ' + mZip[1] + '…');
        }
      } else if (firstUpper === 'Y') {
        const mVoiceProxy = trimmed.match(RE_VOICE_PROXY_BLOCKED);
        if (mVoiceProxy) {
          return replaceTrimmed(
            raw,
            trimmed,
            '当前网络代理拦截了语音听写服务。请联系管理员放行至 ' + mVoiceProxy[1].trim() + ' 的连接。'
          );
        }
        const mVoiceHttp2Tls = trimmed.match(RE_VOICE_NET_HTTP2_TLS);
        if (mVoiceHttp2Tls) {
          return replaceTrimmed(
            raw,
            trimmed,
            '当前网络拦截了语音听写服务。请联系管理员放行至 ' +
              mVoiceHttp2Tls[1].trim() +
              ' 的 HTTP/2 连接，并将其排除在 TLS 检查之外。'
          );
        }
        const mVoiceHttp2 = trimmed.match(RE_VOICE_NET_HTTP2);
        if (mVoiceHttp2) {
          return replaceTrimmed(
            raw,
            trimmed,
            '当前网络拦截了语音听写服务。请联系管理员放行至 ' + mVoiceHttp2[1].trim() + ' 的 HTTP/2 连接。'
          );
        }
        const mVoiceTls = trimmed.match(RE_VOICE_NET_TLS);
        if (mVoiceTls) {
          return replaceTrimmed(
            raw,
            trimmed,
            '当前网络拦截了语音听写服务。请联系管理员将 ' + mVoiceTls[1].trim() + ' 排除在 TLS 检查之外。'
          );
        }
        const mAttachUpTo = trimmed.match(RE_ATTACH_UP_TO_FILES);
        if (mAttachUpTo) {
          return replaceTrimmed(raw, trimmed, '每条消息最多可附加 ' + mAttachUpTo[1] + ' 个文件。');
        }
        const mUpdInt = trimmed.match(RE_UPDATE_INTERRUPT_CONVS);
        if (mUpdInt) {
          return replaceTrimmed(
            raw,
            trimmed,
            '您有 ' + mUpdInt[1] + ' 个进行中的会话。更新会将其暂停，更新完成后将自动恢复。'
          );
        }
        const mUpdCan = trimmed.match(RE_UPDATE_CANCEL_CONVS);
        if (mUpdCan) {
          return replaceTrimmed(
            raw,
            trimmed,
            '您有 ' + mUpdCan[1] + ' 个进行中的会话。更新会将其取消，之后需要您手动重新启动。'
          );
        }
        const mPlan = trimmed.match(RE_YOUR_PLAN);
        if (mPlan) {
          return replaceTrimmed(raw, trimmed, '当前套餐：' + mPlan[1].trim());
        }
        const mUsed = trimmed.match(RE_USED_LIMIT);
        if (mUsed) {
          const degreeMap = { some: '部分', all: '全部', most: '大部分' };
          const typeMap = { weekly: '每周', '5-hour': '5 小时', 'five-hour': '5 小时', daily: '每日' };
          const degree = degreeMap[mUsed[1].toLowerCase()] || mUsed[1];
          const type = typeMap[mUsed[2].toLowerCase()] || mUsed[2];
          const timeStr = formatLongDurationZh(mUsed[3]);
          return replaceTrimmed(raw, trimmed, '您已消耗' + degree + type + '额度，将在 ' + timeStr + ' 后完全重置。');
        }
        const mDailyRef = trimmed.match(RE_YOUR_DAILY_LIMIT_REFRESH);
        if (mDailyRef) {
          return replaceTrimmed(raw, trimmed, '您的每日限额将在 ' + formatLongDurationZh(mDailyRef[1]) + '后刷新。');
        }
        const mHitWkNo5h = trimmed.match(RE_HIT_WEEKLY_NO_5H);
        if (mHitWkNo5h) {
          return replaceTrimmed(
            raw,
            trimmed,
            '您已达到每周限额，当前不适用 5 小时限额。您的每周限额将在 ' + formatLongDurationZh(mHitWkNo5h[1]) + '后完全刷新。'
          );
        }
        const mHit5hNoWk = trimmed.match(RE_HIT_5H_NO_WEEKLY);
        if (mHit5hNoWk) {
          return replaceTrimmed(
            raw,
            trimmed,
            '您已达到 5 小时限额，当前不适用每周限额。您的 5 小时限额将在 ' + formatLongDurationZh(mHit5hNoWk[1]) + '后刷新。'
          );
        }
        const mHitCred = trimmed.match(RE_HIT_LIMIT_CREDITS);
        if (mHitCred) {
          const typeZh = mHitCred[1].toLowerCase() === 'weekly' ? '每周' : ' 5 小时';
          const upgZh = mHitCred[3] ? '或升级至更高级别方案' : '';
          return replaceTrimmed(
            raw,
            trimmed,
            '您已达到' + typeZh + '限额，将在 ' + formatLongDurationZh(mHitCred[2]) + '后刷新。若使用受支持的付费方案，期间可使用 AI 点数' + upgZh + '。'
          );
        }
        const mHitPayg = trimmed.match(RE_HIT_LIMIT_PAYG);
        if (mHitPayg) {
          const typeZh = mHitPayg[1].toLowerCase() === 'weekly' ? '每周' : ' 5 小时';
          return replaceTrimmed(
            raw,
            trimmed,
            '您已达到' + typeZh + '限额，将在 ' + formatLongDurationZh(mHitPayg[2]) + '后刷新。如需随用随付超额用量，请联系管理员。'
          );
        }
        const mNotUsed = trimmed.match(RE_NOT_USED_LIMIT);
        if (mNotUsed) {
          const typeMap = { weekly: '每周', '5-hour': '5 小时', 'five-hour': '5 小时', daily: '每日' };
          const type = typeMap[mNotUsed[1].toLowerCase()] || mNotUsed[1];
          return replaceTrimmed(raw, trimmed, '您尚未消耗任何' + type + '额度。');
        }
        const mQuotaY = translateQuotaExhaustedZh(trimmed);
        if (mQuotaY) return replaceTrimmed(raw, trimmed, mQuotaY);
      } else if (firstUpper === 'A') {
        const mAgentNote = trimmed.match(RE_AGENT_NOTE_UNVERIFIED);
        if (mAgentNote) return replaceTrimmed(raw, trimmed, '智能体备注（未验证）：' + mAgentNote[1].trim());
        const mAllowDns = trimmed.match(RE_ALLOWED_HOST_EXACT_DNS);
        if (mAllowDns) {
          return replaceTrimmed(
            raw,
            trimmed,
            '允许的主机“' + mAllowDns[1] + '”必须是确切的 DNS 主机名（例如 api.example.com）。'
          );
        }
        const mAudAlt = trimmed.match(RE_MEDIA_ALT_PREFIX);
        if (mAudAlt) return replaceTrimmed(raw, trimmed, '音频：“' + mAudAlt[2] + '”');
        const mAuthIn = trimmed.match(RE_AUTHORIZE_IN_APP);
        if (mAuthIn) return replaceTrimmed(raw, trimmed, '在 ' + mAuthIn[1].trim() + ' 中授权');
        const mAvailCloud = trimmed.match(RE_AVAIL_CLOUD_CONV_AS);
        if (mAvailCloud) {
          return replaceTrimmed(raw, trimmed, '可供您的云端对话使用（显示为“' + mAvailCloud[1].trim() + '”）');
        }
        const mAddBundInst = trimmed.match(RE_ADD_BUNDLE_INSTALLS);
        if (mAddBundInst) {
          return replaceTrimmed(
            raw,
            trimmed,
            '添加组合包将安装 ' + mAddBundInst[1] + ' 个插件' + (mAddBundInst[2] ? '；您已安装的插件将保持不变。' : '。')
          );
        }
        const mAddedSrvFail = trimmed.match(RE_ADDED_SERVER_FAILED);
        if (mAddedSrvFail) {
          return replaceTrimmed(raw, trimmed, '已添加“' + mAddedSrvFail[1].trim() + '”，但未能启动');
        }
        const mAddedUpdIn = trimmed.match(RE_ADDED_WITH_UPDATE_IN);
        if (mAddedUpdIn) {
          return replaceTrimmed(raw, trimmed, '已随组合包 ' + mAddedUpdIn[1].trim() + ' 更新添加');
        }
        const mAllPlugBlkReason = trimmed.match(RE_ALL_PLUGINS_BLOCKED_REASON);
        if (mAllPlugBlkReason) {
          return replaceTrimmed(raw, trimmed, '此组合包中的所有插件均已被组织策略阻止：' + mAllPlugBlkReason[1].trim());
        }
        const mAllowDur = trimmed.match(RE_ALLOW_FOR_DURATION);
        if (mAllowDur) {
          return replaceTrimmed(raw, trimmed, '允许 ' + mAllowDur[1] + (/^h/i.test(mAllowDur[2]) ? ' 小时' : ' 分钟'));
        }
        const mAlsoSaved = trimmed.match(RE_ALSO_SAVED_IN);
        if (mAlsoSaved) return replaceTrimmed(raw, trimmed, '也已保存在 ' + mAlsoSaved[1].trim());
        const mAlwaysNoApp = trimmed.match(RE_ALWAYS_NOT_OFFERED_APP);
        if (mAlwaysNoApp) {
          return replaceTrimmed(
            raw,
            trimmed,
            '无法为 ' + mAlwaysNoApp[1].trim() + ' 提供“始终允许”：它以独立可执行文件运行，不包含应用包。'
          );
        }
        const mMcpUrlDup = trimmed.match(RE_MCP_URL_ALREADY_CONFIGURED);
        if (mMcpUrlDup) {
          return replaceTrimmed(raw, trimmed, '已存在使用此 URL 的 MCP 服务器：' + mMcpUrlDup[1].trim() + '。');
        }
        const mAutoDualWs = trimmed.match(RE_AUTO_CREATE_DUAL_WS);
        if (mAutoDualWs) {
          return replaceTrimmed(
            raw,
            trimmed,
            '开始对话时自动创建新的 ' +
              mAutoDualWs[1].trim() +
              ' 和 ' +
              mAutoDualWs[2].trim() +
              ' 工作区' +
              (mAutoDualWs[3] ? '，并复用 ' + mAutoDualWs[3].trim() : '')
          );
        }
        const mAutoSingleWs = trimmed.match(RE_AUTO_CREATE_SINGLE_WS);
        if (mAutoSingleWs) {
          return replaceTrimmed(
            raw,
            trimmed,
            '开始对话时自动创建新的 ' +
              mAutoSingleWs[1].trim() +
              ' 工作区' +
              (mAutoSingleWs[2] ? '，并复用 ' + mAutoSingleWs[2].trim() : '')
          );
        }
        const mAlwaysPat = trimmed.match(RE_ALWAYS_ALLOW_PATTERN);
        if (mAlwaysPat) return replaceTrimmed(raw, trimmed, "始终允许 '" + mAlwaysPat[1] + "'");
        const mAcceptInv = trimmed.match(RE_INVITE_ACTION_TO);
        if (mAcceptInv) {
          return replaceTrimmed(raw, trimmed, '接受对 ' + mAcceptInv[2].trim() + ' 的邀请');
        }
        const mCred = trimmed.match(RE_AVAILABLE_AI_CREDITS);
        if (mCred) {
          return replaceTrimmed(raw, trimmed, '可用 AI 点数：' + mCred[1].trim());
        }
        const mAlwaysAllow = trimmed.match(RE_ALWAYS_ALLOW_APP);
        if (mAlwaysAllow) {
          return replaceTrimmed(raw, trimmed, '始终允许 ' + mAlwaysAllow[1].trim() + '（删除或发送前仍会询问）');
        }
        const mAddCred = trimmed.match(RE_ADD_CRED_TITLE);
        if (mAddCred) {
          const kindZh = mAddCred[1].toLowerCase() === 'network secret' ? '网络密钥' : '环境变量';
          return replaceTrimmed(raw, trimmed, '添加' + kindZh + '：' + mAddCred[2].trim());
        }
      }

      if (firstUpper === 'S' && trimmed.length < 240) {
        const mSideStart = trimmed.match(RE_STARTED_SIDE_QUOTE);
        if (mSideStart) {
          const quote = mSideStart[2].trim();
          const zh = mSideStart[1] === 'during' ? '发起于「' + quote + '」期间' : '发起自「' + quote + '」';
          return replaceTrimmed(raw, trimmed, zh);
        }
      }

      if (trimmed.length < 40 && firstUpper === 'E') {
        const mExit = trimmed.match(RE_EXITED_CODE_ONLY);
        if (mExit) {
          return replaceTrimmed(raw, trimmed, '退出码 ' + mExit[1] + (mExit[2] ? '。' : ''));
        }
      }
      if (trimmed.length < 240 && trimmed.includes('Exited with code')) {
        const mSumExit = trimmed.match(RE_SUMMARY_EXITED_CODE);
        if (mSumExit) {
          return replaceTrimmed(raw, trimmed, mSumExit[1].trim() + ' · 退出码 ' + mSumExit[2]);
        }
      }

      const lastCh = trimmed.charCodeAt(trimmed.length - 1);
      if (lastCh === 41) {
        if (RE_SUFFIX_DEFAULT.test(trimmed)) {
          const base = trimmed.replace(RE_SUFFIX_DEFAULT, '').trim();
          if (base) {
            const baseZh = resolveContextualDictTranslation(base, contextEl, lookupRawDict(base), false) || base;
            return replaceTrimmed(raw, trimmed, baseZh + '（默认）');
          }
        }
        if (RE_SUFFIX_EXPERIMENTAL.test(trimmed)) {
          const base = trimmed.replace(RE_SUFFIX_EXPERIMENTAL, '').trim();
          if (base) {
            const baseZh = resolveContextualDictTranslation(base, contextEl, lookupRawDict(base), false) || base;
            return replaceTrimmed(raw, trimmed, baseZh + '（实验性）');
          }
        }
        if (RE_SUFFIX_ARCHIVED.test(trimmed)) {
          const base = trimmed.replace(RE_SUFFIX_ARCHIVED, '').trim();
          if (base) {
            return replaceTrimmed(raw, trimmed, base + '（已归档）');
          }
        }
      }
      if (lastCh === 116 || lastCh === 84) {
        const mModLim = trimmed.match(RE_MODEL_NAMED_LIMIT);
        if (mModLim) {
          const pZh = NAMED_PERIOD_MAP[mModLim[2].toLowerCase()] || mModLim[2];
          return replaceTrimmed(raw, trimmed, mModLim[1].trim() + ' ' + pZh + '限额');
        }
      }

      return null;
    }

    // 拦截翻译 Electron 原生右键菜单（window.electronNative.showContextMenu 传入前由 ogb/mgb .map 构造的菜单描述符）
    const origArrayMap =
      typeof window.__ag_orig_array_map === 'function' && !window.__ag_orig_array_map.__agPatchedArrayMap
        ? window.__ag_orig_array_map
        : !Array.prototype.map.__agPatchedArrayMap
        ? Array.prototype.map
        : null;
    if (origArrayMap) {
      window.__ag_orig_array_map = origArrayMap;
    }
    const hasOwn = Object.prototype.hasOwnProperty;
    const SKIP_NATIVE_MENU_ID_RE =
      /^(?:project-(?!new$|remove$)|workspace-(?!new$|remove$)|worktree-(?!new$|remove$)|group-(?!new$|remove$)|message-timestamp$)/;

    function isNativeContextMenuEntry(item) {
      if (!item || typeof item !== 'object' || item.constructor !== Object) return false;
      if (item.type === 'separator') return true;
      return (
        (typeof item.label === 'string' || item.label === undefined) &&
        hasOwn.call(item, 'accelerator') &&
        ((hasOwn.call(item, 'checked') && hasOwn.call(item, 'disabled') && !('onClick' in item)) ||
          (hasOwn.call(item, 'click') && hasOwn.call(item, 'enabled') && typeof item.click === 'function'))
      );
    }

    function translateNativeMenuItemLabel(rawLabel, itemId) {
      if (!rawLabel || typeof rawLabel !== 'string') return rawLabel;
      if (itemId && SKIP_NATIVE_MENU_ID_RE.test(String(itemId))) return rawLabel;
      if (itemId === 'pin' && rawLabel === 'Pin') return '置顶';
      if (itemId === 'pin' && rawLabel === 'Unpin') return '取消置顶';
      const next = computeTextTranslation(rawLabel, null);
      return typeof next === 'string' ? next : rawLabel;
    }

    const patchedArrayMap = function map(callback) {
      const res =
        arguments.length > 1 ? origArrayMap.call(this, callback, arguments[1]) : origArrayMap.call(this, callback);
      if (!Array.isArray(res)) return res;
      const len = res.length;
      if (len === 0 || len > 64) return res;
      let probe = null;
      for (let i = 0; i < len; i++) {
        const cand = res[i];
        if (!cand || typeof cand !== 'object' || cand.constructor !== Object) return res;
        if (cand.type === 'separator') continue;
        probe = cand;
        break;
      }
      if (!probe || !hasOwn.call(probe, 'accelerator') || !isNativeContextMenuEntry(probe)) {
        return res;
      }
      try {
        for (let i = 0; i < len; i++) {
          const entry = res[i];
          if (entry && isNativeContextMenuEntry(entry) && typeof entry.label === 'string' && entry.label) {
            entry.label = translateNativeMenuItemLabel(entry.label, entry.id);
          }
        }
      } catch (e) {}
      return res;
    };
    patchedArrayMap.__agPatchedArrayMap = true;

    if (origArrayMap) {
      Object.defineProperty(Array.prototype, 'map', {
        value: patchedArrayMap,
        writable: true,
        configurable: true,
        enumerable: false
      });
    }
    if (Array.isArray(window.__ag_cleanup_fns)) {
      window.__ag_cleanup_fns.push(restoreNativeArrayMap);
    }

    function translateTextNode(node) {
      const currentVal = node.nodeValue;
      const rec = origTextMap.get(node);
      if (!currentVal && !(rec && rec.lastVal === '')) return;

      if (rec && rec.lastVal === currentVal && rec.ver === PATCH_VERSION) {
        return;
      }
      const origRaw = rec && rec.lastVal === currentVal ? rec.origRaw : currentVal;

      const nextVal = computeTextTranslation(origRaw, node.parentElement);
      if (nextVal !== null) {
        origTextMap.set(node, { origRaw, lastVal: nextVal, ver: PATCH_VERSION });
        if (node.nodeValue !== nextVal) {
          node.nodeValue = nextVal;
        }
      } else if (rec && rec.lastVal === currentVal) {
        node.nodeValue = origRaw;
        origTextMap.delete(node);
      }
    }

    const I18N_ATTR_MISS_SEQ = (window.__ag_i18n_boot_seq = (window.__ag_i18n_boot_seq || 0) + 1);
    const ATTR_ORIG_MAP = {
      title: 'data-ag-orig-title',
      placeholder: 'data-ag-orig-placeholder',
      'aria-label': 'data-ag-orig-aria-label'
    };

    function translateSingleAttr(el, attrName, origDataAttr, customResolver) {
      const verProp = '__ag_attr_ver_' + attrName;
      const missValProp = '__ag_attr_miss_val_' + attrName;
      const missSeqProp = '__ag_attr_miss_seq_' + attrName;
      const lastDataAttr = origDataAttr + '-last';
      const cur = el.getAttribute(attrName);
      if (!cur) {
        if (el.hasAttribute(origDataAttr)) el.removeAttribute(origDataAttr);
        if (el.hasAttribute(lastDataAttr)) el.removeAttribute(lastDataAttr);
        delete el[verProp];
        delete el[missValProp];
        delete el[missSeqProp];
        return;
      }
      const savedOrig = el.getAttribute(origDataAttr);
      const savedLast = el.getAttribute(lastDataAttr);
      if (savedOrig !== null && savedLast === cur && el[verProp] === PATCH_VERSION) {
        return;
      }
      if (savedOrig === null && el[missSeqProp] === I18N_ATTR_MISS_SEQ && el[missValProp] === cur) {
        return;
      }
      const origVal = savedOrig !== null && savedLast === cur ? savedOrig : cur;
      const trimmed = origVal.trim();
      const shouldSkipAttr = attrName === 'aria-label' && SKIP_ARIA_LABEL_VALUES.has(trimmed);
      const nextVal = shouldSkipAttr
        ? null
        : customResolver
        ? customResolver(trimmed, el)
        : typeof DICT[trimmed] === 'string'
        ? DICT[trimmed]
        : null;
      if (typeof nextVal === 'string') {
        if (savedOrig !== origVal) el.setAttribute(origDataAttr, origVal);
        if (savedLast !== nextVal) el.setAttribute(lastDataAttr, nextVal);
        el[verProp] = PATCH_VERSION;
        delete el[missValProp];
        delete el[missSeqProp];
        if (cur !== nextVal) {
          el.setAttribute(attrName, nextVal);
        }
      } else {
        if (savedOrig !== null && savedLast === cur) {
          el.setAttribute(attrName, savedOrig);
        }
        if (savedOrig !== null) el.removeAttribute(origDataAttr);
        if (savedLast !== null) el.removeAttribute(lastDataAttr);
        el[verProp] = PATCH_VERSION;
        el[missValProp] = origVal;
        el[missSeqProp] = I18N_ATTR_MISS_SEQ;
      }
    }

    function resolveAttrTranslation(atrim, el) {
      const directHit = lookupRawDict(atrim);
      if (typeof directHit === 'string') {
        const resolved = resolveContextualDictTranslation(atrim, el, directHit, true);
        return typeof resolved === 'string' ? resolved : null;
      }
      const mModel = atrim.match(RE_ARIA_MODEL);
      if (mModel) {
        let mName = mModel[1].trim();
        let noteZh = '';
        const sepMatch = mName.match(/(?:,\s+|\.\s+)/);
        if (sepMatch && sepMatch.index > 0) {
          const maybeNote = mName.slice(sepMatch.index + sepMatch[0].length).trim();
          const noteStem = maybeNote.endsWith('.') ? maybeNote.slice(0, -1).trim() : maybeNote;
          const noteHit = lookupRawDict(maybeNote) || (noteStem !== maybeNote ? lookupRawDict(noteStem) : undefined);
          if (typeof noteHit === 'string' && noteHit) {
            mName = mName.slice(0, sepMatch.index).trim();
            noteZh = '（' + noteHit + '）';
          }
        }
        if (mName === 'Select model') return '模型，当前：选择模型' + noteZh;
        return '模型，当前：' + mName + noteZh;
      }
      const lookupPerm = (s) => {
        if (s && s.toLowerCase() === 'default') return '敏感确认 (Default)';
        return lookupRawDict(s) || DICT[s.charAt(0).toUpperCase() + s.slice(1).toLowerCase()] || s;
      };
      const mPermSel = atrim.match(RE_ARIA_PERM_SEL);
      if (mPermSel) {
        const pMode = mPermSel[1].trim();
        return '权限模式，当前：' + lookupPerm(pMode);
      }
      const mPermFixed = atrim.match(RE_ARIA_PERM_FIXED);
      if (mPermFixed) {
        const pMode = mPermFixed[1].trim();
        const rawNote = (mPermFixed[2] || mPermFixed[3] || '').trim();
        if (!rawNote) {
          return '权限模式：' + lookupPerm(pMode);
        }
        const mappedNote =
          rawNote.toLowerCase() === 'cannot be changed mid-conversation'
            ? '会话中途无法更改'
            : lookupRawDict(rawNote) || computeTextTranslation(rawNote, el) || rawNote;
        return '权限模式：' + lookupPerm(pMode) + '（' + mappedNote + '）';
      }
      const mTurn = atrim.match(RE_ARIA_TURN);
      if (mTurn) {
        if (mTurn[3] && mTurn[4]) {
          return '第 ' + mTurn[3] + ' / ' + mTurn[4] + ' 轮对话';
        }
        const roleZh = mTurn[2].toLowerCase() === 'user' ? '用户' : '智能体';
        return '第 ' + mTurn[1] + ' 轮对话（' + roleZh + '）';
      }
      const mOlder = atrim.match(RE_ARIA_LOAD_OLDER);
      if (mOlder) {
        if (mOlder[2] && mOlder[3]) {
          return '加载更早的消息（当前显示 ' + mOlder[2] + ' / ' + mOlder[3] + '）';
        }
        return '加载更早的 ' + mOlder[1] + ' 轮对话';
      }
      const mBranch = atrim.match(RE_ARIA_BRANCH);
      if (mBranch) {
        const bName = mBranch[1].trim();
        return '分支，当前：' + (bName === 'Select branch' ? '选择分支' : bName);
      }
      const mProj = atrim.match(RE_ARIA_PROJECT);
      if (mProj) {
        const pName = mProj[1].trim();
        return '选择项目，当前：' + (pName === 'No project' || pName === 'No Project' ? '未关联项目' : pName);
      }
      const mLoc = atrim.match(RE_ARIA_LOCATION);
      if (mLoc) {
        const locName = mLoc[1].trim();
        const locLow = locName.toLowerCase();
        const mappedLoc =
          locLow === 'this computer' ? '本机' : locLow === 'cloud' ? '云端' : locLow === 'remote' ? '远程' : lookupRawDict(locName) || locName;
        return '智能体运行位置，当前：' + mappedLoc;
      }
      const mVer = atrim.match(RE_ARIA_VERSION);
      if (mVer) {
        return '版本 ' + mVer[1].trim();
      }
      return computeTextTranslation(atrim, el);
    }

    function translateElementAttrs(el) {
      if (!el || el.nodeType !== 1) return;
      translateSingleAttr(el, 'title', 'data-ag-orig-title', resolveAttrTranslation);
      translateSingleAttr(el, 'placeholder', 'data-ag-orig-placeholder', resolveAttrTranslation);
      translateSingleAttr(el, 'aria-label', 'data-ag-orig-aria-label', resolveAttrTranslation);
    }

    const walkerFilter = {
      acceptNode(node) {
        if (node.nodeType === 1) {
          if (node.matches && node.matches(EXCLUDE_SELECTOR)) {
            if (node.isConnected && node.matches(TEXT_IMMUTABLE_EXCLUDE_SELECTOR)) {
              immutableTextExclCache.set(node, true);
            }
            if (
              (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA') &&
              canTranslateElementAttrs(node) &&
              (node.hasAttribute('title') || node.hasAttribute('aria-label') || node.hasAttribute('placeholder'))
            ) {
              translateElementAttrs(node);
            }
            return NodeFilter.FILTER_REJECT;
          }
          if (
            node.hasAttribute &&
            (node.hasAttribute('title') || node.hasAttribute('aria-label') || node.hasAttribute('placeholder'))
          ) {
            translateElementAttrs(node);
          }
          return NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    };

    function scanAndTranslate(root = document.body) {
      if (!root) return;
      if (root.nodeType === 3) {
        if (root.parentElement && !isExcludedElement(root.parentElement)) {
          translateTextNode(root);
        }
        return;
      }
      if (root.nodeType !== 1) return;
      if (isExcludedElement(root)) {
        if (
          (root.tagName === 'INPUT' || root.tagName === 'TEXTAREA') &&
          canTranslateElementAttrs(root) &&
          (root.hasAttribute('title') || root.hasAttribute('aria-label') || root.hasAttribute('placeholder'))
        ) {
          translateElementAttrs(root);
        }
        return;
      }

      if (
        root.hasAttribute &&
        (root.hasAttribute('title') || root.hasAttribute('aria-label') || root.hasAttribute('placeholder'))
      ) {
        translateElementAttrs(root);
      }

      const walker = document.createTreeWalker(
        root,
        NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
        walkerFilter
      );
      while (walker.nextNode()) {
        translateTextNode(walker.currentNode);
      }
    }

    scanBodyFn = scanAndTranslate;
    if (document.body) {
      scanAndTranslate(document.body);
      i18nInitialScanDone = true;
    }

    const dirtyRoots = new Set();
    let disposed = false;
    let pending = false;
    let rafId = null;
    let fallbackTimer = null;

    function clearScheduledFlush() {
      pending = false;
      if (rafId !== null) {
        if (typeof cancelAnimationFrame === 'function') {
          try {
            cancelAnimationFrame(rafId);
          } catch (e) {}
        }
        rafId = null;
      }
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
    }

    function flushTranslations() {
      clearScheduledFlush();
      if (disposed) return;
      if (dirtyRoots.size === 0) return;

      if (dirtyRoots.size > 200) {
        dirtyRoots.clear();
        try {
          scanAndTranslate(document.body);
        } catch (e) {}
        return;
      }

      const roots = Array.from(dirtyRoots);
      const rootSet = new Set(roots);
      dirtyRoots.clear();

      for (let i = 0; i < roots.length; i++) {
        const r = roots[i];
        if (!r || !r.isConnected) continue;
        let covered = false;
        for (let p = r.parentNode; p; p = p.parentNode) {
          if (rootSet.has(p)) {
            covered = true;
            break;
          }
        }
        if (!covered) {
          try {
            scanAndTranslate(r);
          } catch (e) {}
        }
      }
    }

    function scheduleFlush() {
      if (disposed || pending) return;
      pending = true;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(flushTranslations);
      }
      fallbackTimer = setTimeout(flushTranslations, 80);
    }

    window.__ag_i18n_observer = new MutationObserver((mutations) => {
      if (disposed) return;
      const batchSafeSet = new Set();
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (m.type === 'characterData') {
          const t = m.target;
          if (!t) continue;
          const rec = origTextMap.get(t);
          if (rec && rec.lastVal === t.nodeValue && rec.ver === PATCH_VERSION) continue;
          if (t.parentElement && !isExcludedElement(t.parentElement, batchSafeSet)) {
            dirtyRoots.add(t);
          }
        } else if (m.type === 'attributes') {
          const el = m.target;
          if (!el || el.nodeType !== 1) continue;
          const attrName = m.attributeName;
          const origAttr = attrName ? ATTR_ORIG_MAP[attrName] : null;
          if (origAttr) {
            const curVal = el.getAttribute(attrName);
            if (
              curVal &&
              el['__ag_attr_ver_' + attrName] === PATCH_VERSION &&
              el.getAttribute(origAttr) !== null &&
              el.getAttribute(origAttr + '-last') === curVal
            ) {
              continue;
            }
          }
          if (canTranslateElementAttrs(el, batchSafeSet)) {
            try {
              if (origAttr) {
                translateSingleAttr(el, attrName, origAttr, resolveAttrTranslation);
              } else {
                translateElementAttrs(el);
              }
            } catch (e) {}
          }
        } else if (m.type === 'childList' && m.addedNodes.length > 0) {
          if (m.target && m.target.nodeType === 1 && isExcludedElement(m.target, batchSafeSet)) {
            continue;
          }
          for (let j = 0; j < m.addedNodes.length; j++) {
            const n = m.addedNodes[j];
            if (n.nodeType === 1 || n.nodeType === 3) {
              dirtyRoots.add(n);
            }
          }
        }
      }
      if (dirtyRoots.size > 0) {
        scheduleFlush();
      }
    });

    if (document.body) {
      window.__ag_i18n_observer.observe(document.body, I18N_OBS_OPTS);
    }
    if (Array.isArray(window.__ag_cleanup_fns)) {
      window.__ag_cleanup_fns.push(() => {
        disposed = true;
        clearScheduledFlush();
        dirtyRoots.clear();
        if (window.__ag_i18n_observer) {
          try {
            window.__ag_i18n_observer.disconnect();
          } catch (e) {}
          window.__ag_i18n_observer = null;
        }
      });
    }
  } else {
    restoreNativeArrayMap();
    const needDomRestore = !MODULES.i18n || Boolean(window.__ag_i18n_dom_active);
    window.__ag_i18n_dom_active = false;
    if (!needDomRestore) {
      i18nInitialScanDone = true;
    } else if (document.body) {
      // 若用户在配置中关闭了 i18n 模块，或移除了自定义覆写并退回官方中文让路态，实时还原插件曾改写过的文本与属性
      restoreAllTranslations(document.body);
      i18nInitialScanDone = true;
    }
  }
