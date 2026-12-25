/**
 * 统一的内联 SVG 图标集。
 * - 每个图标都是无状态函数组件，接受可选的 size 参数（默认各图标不同）。
 * - 使用 currentColor 继承文字颜色，因此图标会随主题/DOM 颜色自动变化。
 * - 所有图标共用 base() 生成的公共属性（24 视图框、描边风格），保持视觉一致。
 * - 下列图标均为纯声明式 SVG，无需逐个注释。
 */
/** 生成所有图标共用的 SVG 属性：统一线宽、圆角端点、无填充的描边风格 */
const base = (size) => ({
  width: size,
  height: size,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round",
  strokeLinejoin: "round",
});

export const IconPlus = ({ size = 16 }) => (
  <svg {...base(size)}><path d="M12 5v14M5 12h14" /></svg>
);

export const IconPlay = ({ size = 14 }) => (
  <svg {...base(size)} fill="currentColor" stroke="none">
    <path d="M7 4.5v15l12-7.5z" />
  </svg>
);

export const IconStop = ({ size = 13 }) => (
  <svg {...base(size)} fill="currentColor" stroke="none">
    <rect x="6" y="6" width="12" height="12" rx="1.5" />
  </svg>
);

export const IconFolder = ({ size = 15 }) => (
  <svg {...base(size)}>
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
  </svg>
);

export const IconFile = ({ size = 14 }) => (
  <svg {...base(size)}>
    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
    <path d="M14 3v5h5" />
  </svg>
);

export const IconChevronDown = ({ size = 12 }) => (
  <svg {...base(size)}><path d="M6 9l6 6 6-6" /></svg>
);

export const IconChevronRight = ({ size = 12 }) => (
  <svg {...base(size)}><path d="M9 6l6 6-6 6" /></svg>
);

export const IconClose = ({ size = 14 }) => (
  <svg {...base(size)}><path d="M6 6l12 12M18 6L6 18" /></svg>
);

export const IconServer = ({ size = 14 }) => (
  <svg {...base(size)}>
    <rect x="3" y="4" width="18" height="6" rx="1.5" />
    <rect x="3" y="14" width="18" height="6" rx="1.5" />
    <path d="M7 7h.01M7 17h.01" />
  </svg>
);

export const IconTerminal = ({ size = 40 }) => (
  <svg {...base(size)} strokeWidth={1.4}>
    <rect x="2.5" y="4" width="19" height="16" rx="2" />
    <path d="M6.5 9l3 3-3 3M12.5 15h5" />
  </svg>
);

export const IconMonitor = ({ size = 15 }) => (
  <svg {...base(size)}>
    <rect x="3" y="4" width="18" height="13" rx="2" />
    <path d="M8 21h8M12 17v4" />
    <path d="M7 12l2.5-2.5L12 12l3-3 2 2" />
  </svg>
);

export const IconSwap = ({ size = 15 }) => (
  <svg {...base(size)}>
    <path d="M4 8h15M16 5l3 3-3 3M20 16H5M8 13l-3 3 3 3" />
  </svg>
);

export const IconCheck = ({ size = 14 }) => (
  <svg {...base(size)}><path d="M4 12l5 5L20 6" /></svg>
);

export const IconAlert = ({ size = 14 }) => (
  <svg {...base(size)}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v6M12 16.5h.01" />
  </svg>
);

export const IconRefresh = ({ size = 14 }) => (
  <svg {...base(size)}>
    <path d="M20 11a8 8 0 1 0-2.3 5.7" />
    <path d="M20 4v7h-7" />
  </svg>
);

export const IconEdit = ({ size = 13 }) => (
  <svg {...base(size)}>
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z" />
  </svg>
);

export const IconCopy = ({ size = 13 }) => (
  <svg {...base(size)}>
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" />
  </svg>
);

export const IconTrash = ({ size = 13 }) => (
  <svg {...base(size)}>
    <path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1L5 6" />
    <path d="M10 11v6M14 11v6" />
  </svg>
);

export const IconUpload = ({ size = 13 }) => (
  <svg {...base(size)}>
    <path d="M12 16V4M7 9l5-5 5 5" />
    <path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" />
  </svg>
);

export const IconDownload = ({ size = 13 }) => (
  <svg {...base(size)}>
    <path d="M12 4v12M7 11l5 5 5-5" />
    <path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" />
  </svg>
);

export const IconPaste = ({ size = 13 }) => (
  <svg {...base(size)}>
    <rect x="8" y="4" width="12" height="17" rx="2" />
    <path d="M16 4V3a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h3" />
  </svg>
);

export const IconSettings = ({ size = 15 }) => (
  <svg {...base(size)}>
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.38a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.64 15a1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.62 9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.64a1.7 1.7 0 0 0 1.03-1.56V3a2 2 0 1 1 4 0v.09A1.7 1.7 0 0 0 15 4.62a1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.36 9v.09A1.7 1.7 0 0 0 21 10.12h.09a2 2 0 1 1 0 4H21a1.7 1.7 0 0 0-1.6 1.03z" />
  </svg>
);

export const IconInfo = ({ size = 15 }) => (
  <svg {...base(size)}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 11v5M12 7.8v.2" />
  </svg>
);

/** 文件权限（锁） */
export const IconLock = ({ size = 13 }) => (
  <svg {...base(size)}>
    <rect x="4" y="10" width="16" height="11" rx="2" />
    <path d="M8 10V7a4 4 0 0 1 8 0v3" />
  </svg>
);

/** 智能助手（火花/星光） */
export const IconSparkle = ({ size = 15 }) => (
  <svg {...base(size)}>
    <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" />
    <path d="M19 16l.7 1.8L21.5 18.5l-1.8.7L19 21l-.7-1.8-1.8-.7 1.8-.7z" />
  </svg>
);
