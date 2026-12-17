import { Alert, Platform, type AlertButton } from 'react-native';

let installed = false;

/**
 * react-native-web ships an empty Alert.alert() no-op.
 * Installs clean window.alert / window.confirm dialogs once at app boot so every alert and
 * confirmation across the app works reliably in desktop & mobile browsers.
 */
export function installWebAlert() {
  if (installed || Platform.OS !== 'web' || typeof window === 'undefined') return;
  installed = true;

  Alert.alert = (title: string, message?: string, buttons?: AlertButton[]) => {
    const text = [title, message].filter(Boolean).join('\n\n');
    const list = Array.isArray(buttons) ? buttons.filter(Boolean) : [];
    if (list.length >= 2) {
      const action = list.find((b) => b.style !== 'cancel') ?? list[list.length - 1];
      const cancel = list.find((b) => b.style === 'cancel') ?? list[0];
      if (window.confirm(text)) {
        action?.onPress?.();
      } else {
        cancel?.onPress?.();
      }
      return;
    }
    window.alert(text);
    list[0]?.onPress?.();
  };
}
