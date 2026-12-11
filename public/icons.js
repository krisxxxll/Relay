const paths = {
  block: '<circle cx="12" cy="12" r="9"/><path d="m6 6 12 12"/>',
  camera: '<rect x="3" y="6" width="12" height="12" rx="2"/><path d="m15 10 5-3v10l-5-3"/>',
  'camera-off': '<path d="m3 3 18 18M10 6h3a2 2 0 0 1 2 2v3l5-4v8M3 8a2 2 0 0 0 0 1v7a2 2 0 0 0 2 2h10"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  flag: '<path d="M5 21V4m0 1c5-4 9 3 14-1v11c-5 4-9-3-14 1"/>',
  hangup: '<path d="M2.5 13.5a15 15 0 0 1 19 0l-2.6 3.2-4.1-1.6v-2.3a11 11 0 0 0-5.6 0v2.3L5.1 16.7z"/>',
  headphones: '<path d="M3 14v-2a9 9 0 0 1 18 0v2"/><rect x="3" y="13" width="4" height="6" rx="1"/><rect x="17" y="13" width="4" height="6" rx="1"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  message: '<path d="M20.5 11.2a8.6 8.6 0 0 1-8.8 8.4 9 9 0 0 1-3.1-.55L4 20.5l1.2-4.45a8 8 0 0 1-2-4.85A8.55 8.55 0 0 1 12 2.8a8.55 8.55 0 0 1 8.5 8.4Z"/><path d="M8 11.3h.1m3.9 0h.1m3.9 0h.1"/>',
  mic: '<rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5 11v1a7 7 0 0 0 14 0v-1m-7 8v3m-3 0h6"/>',
  'mic-off': '<path d="m3 3 18 18M9 10v2a3 3 0 0 0 5 2m1-4V6a3 3 0 0 0-5-2m-5 7v1a7 7 0 0 0 11.2 5.6M19 11v1a7 7 0 0 1-.2 1.6M12 19v3m-3 0h6"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  phone: '<path d="M7.5 3.5 10 8l-2 2a14 14 0 0 0 6 6l2-2 4.5 2.5v2a2 2 0 0 1-2.1 2A16.9 16.9 0 0 1 3.5 5.6a2 2 0 0 1 2-2.1z"/>',
  screen: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4m-3-10 3-3 3 3m-3-3v6"/>',
  send: '<path d="m3 4 18 8-18 8 3-8-3-8Zm3 8h15"/>',
  shield: '<path d="M12 22c5-2.4 8-5.6 8-10V5l-8-3-8 3v7c0 4.4 3 7.6 8 10Z"/><path d="m9 12 2 2 4-4"/>',
  unlink: '<path d="M10 13.5 8.5 15a3.5 3.5 0 0 1-5-5L7 6.5a3.5 3.5 0 0 1 5-.1m0 4.1L13.5 9a3.5 3.5 0 0 1 5 5L15 17.5a3.5 3.5 0 0 1-5 .1M3 4l17 16"/>',
  user: '<circle cx="12" cy="8" r="3.3"/><path d="M5 20v-1a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v1"/>',
  users: '<circle cx="9" cy="8" r="3"/><path d="M3 20v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2m1-15a3 3 0 0 1 0 6m5 9v-2a4 4 0 0 0-3-3.9"/>',
  'user-plus': '<circle cx="9" cy="8" r="3.2"/><path d="M3 20v-1a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v1m4-13v6m-3-3h6"/>',
};

export function icon(element, name) {
  element.innerHTML = `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${paths[name] ?? ''}</svg>`;
}

for (const element of document.querySelectorAll('[data-icon]')) icon(element, element.dataset.icon);
