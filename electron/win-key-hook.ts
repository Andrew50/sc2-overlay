import koffi from "koffi";

const WH_KEYBOARD_LL = 13;
const WM_KEYDOWN = 0x0100;
const WM_SYSKEYDOWN = 0x0104;
const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;
const VK_MENU = 0x12;
const VK_LWIN = 0x5b;
const VK_RWIN = 0x5c;

const KBDLLHOOKSTRUCT = koffi.struct("KBDLLHOOKSTRUCT", {
  vkCode: "uint32",
  scanCode: "uint32",
  flags: "uint32",
  time: "uint32",
  dwExtraInfo: "uintptr_t"
});

const LowLevelKeyboardProc = koffi.proto(
  "intptr_t __stdcall LowLevelKeyboardProc(int nCode, uintptr_t wParam, intptr_t lParam)"
);

interface User32Api {
  SetWindowsHookExW: (idHook: number, callback: bigint, module: null, threadId: number) => unknown;
  CallNextHookEx: (hook: unknown, nCode: number, wParam: bigint | number, lParam: bigint | number) => bigint | number;
  UnhookWindowsHookEx: (hook: unknown) => boolean;
  GetAsyncKeyState: (vk: number) => number;
  GetLastError: () => number;
}

let api: User32Api | null = null;

function getApi(): User32Api {
  if (api) {
    return api;
  }
  const user32 = koffi.load("user32.dll");
  const kernel32 = koffi.load("kernel32.dll");
  api = {
    SetWindowsHookExW: user32.func(
      "void * __stdcall SetWindowsHookExW(int idHook, LowLevelKeyboardProc *lpfn, void *hMod, uint32 dwThreadId)"
    ) as User32Api["SetWindowsHookExW"],
    CallNextHookEx: user32.func(
      "intptr_t __stdcall CallNextHookEx(void *hhk, int nCode, uintptr_t wParam, intptr_t lParam)"
    ) as User32Api["CallNextHookEx"],
    UnhookWindowsHookEx: user32.func("bool __stdcall UnhookWindowsHookEx(void *hhk)") as User32Api["UnhookWindowsHookEx"],
    GetAsyncKeyState: user32.func("short __stdcall GetAsyncKeyState(int vKey)") as User32Api["GetAsyncKeyState"],
    GetLastError: kernel32.func("uint32 __stdcall GetLastError()") as User32Api["GetLastError"]
  };
  return api;
}

export interface WindowsKeyBinding {
  id: string;
  vk: number;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  onPress: () => void;
}

let hook: unknown = null;
let callback: bigint | null = null;
let bindings: WindowsKeyBinding[] = [];

function isDown(vk: number): boolean {
  return (Number(getApi().GetAsyncKeyState(vk)) & 0x8000) !== 0;
}

function onHook(nCode: number, wParam: bigint | number, lParam: bigint | number): bigint | number {
  const message = Number(wParam);
  if (nCode >= 0 && (message === WM_KEYDOWN || message === WM_SYSKEYDOWN)) {
    try {
      const info = koffi.decode(lParam, KBDLLHOOKSTRUCT) as { vkCode: number };
      const ctrl = isDown(VK_CONTROL);
      const alt = isDown(VK_MENU);
      const shift = isDown(VK_SHIFT);
      const meta = isDown(VK_LWIN) || isDown(VK_RWIN);
      const match = bindings.find(
        (binding) =>
          binding.vk === info.vkCode &&
          binding.ctrl === ctrl &&
          binding.alt === alt &&
          binding.shift === shift &&
          binding.meta === meta
      );
      if (match) {
        const press = match.onPress;
        setImmediate(press);
        return 1;
      }
    } catch (error) {
      console.error("[hotkey] hook callback failed", error);
    }
  }
  return getApi().CallNextHookEx(hook, nCode, wParam, lParam);
}

export function parseAccelerator(
  accelerator: string
): Pick<WindowsKeyBinding, "vk" | "ctrl" | "alt" | "shift" | "meta"> | null {
  const parts = accelerator
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return null;
  }
  let ctrl = false;
  let alt = false;
  let shift = false;
  let meta = false;
  const key = parts[parts.length - 1] ?? "";
  for (const part of parts.slice(0, -1)) {
    const token = part.toLowerCase();
    if (token === "ctrl" || token === "control" || token === "commandorcontrol" || token === "cmdorctrl") {
      ctrl = true;
    } else if (token === "alt" || token === "option") {
      alt = true;
    } else if (token === "shift") {
      shift = true;
    } else if (token === "super" || token === "meta" || token === "cmd" || token === "command") {
      meta = true;
    } else {
      return null;
    }
  }
  const functionKey = /^f(\d{1,2})$/i.exec(key);
  if (!functionKey) {
    return null;
  }
  const index = Number(functionKey[1]);
  if (index < 1 || index > 24) {
    return null;
  }
  return { vk: 0x6f + index, ctrl, alt, shift, meta };
}

export function setWindowsKeyBindings(next: WindowsKeyBinding[]): boolean {
  bindings = next;
  if (hook) {
    return true;
  }
  const win32 = getApi();
  callback = koffi.register(onHook, koffi.pointer(LowLevelKeyboardProc));
  hook = win32.SetWindowsHookExW(WH_KEYBOARD_LL, callback, null, 0);
  if (!hook) {
    const errorCode = win32.GetLastError();
    console.error(`[hotkey] SetWindowsHookExW failed (${errorCode})`);
    if (callback) {
      koffi.unregister(callback);
      callback = null;
    }
    return false;
  }
  console.log("[hotkey] installed low-level keyboard hook");
  return true;
}

export function clearWindowsKeyHook(): void {
  bindings = [];
  if (hook) {
    getApi().UnhookWindowsHookEx(hook);
    hook = null;
  }
  if (callback) {
    koffi.unregister(callback);
    callback = null;
  }
}
