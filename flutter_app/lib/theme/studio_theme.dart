import 'package:flutter/material.dart';
import 'package:window_manager/window_manager.dart';

/// Shared visual design tokens matching the Web Companion (`src/App.tsx` & `src/components/`)
/// adapted into a Winamp-style modular multi-window rack orchestration.
class StudioColors {
  static const Color bgCanvas = Color(0xFF080B11);
  static const Color bgChrome = Color(0xFF0B0F17);
  static const Color bgRack = Color(0xFF0F1521);
  static const Color bgSurfaceHover = Color(0xFF1E293B);

  static const Color borderSubtle = Color(0xFF1E293B);
  static const Color borderControl = Color(0xFF334155);

  static const Color cyan = Color(0xFF22D3EE);
  static const Color cyanPrimary = Color(0xFF06B6D4);
  static const Color cyanHover = Color(0xFF67E8F9);
  static const Color amber = Color(0xFFF59E0B);
  static const Color amberText = Color(0xFFFCD34D);
  static const Color emerald = Color(0xFF34D399);
  static const Color rose = Color(0xFFF43F5E);
  static const Color violet = Color(0xFFA78BFA);
  static const Color pink = Color(0xFFF472B6);

  static const Color textPrimary = Color(0xFFF1F5F9);
  static const Color textSecondary = Color(0xFF94A3B8);
  static const Color textMuted = Color(0xFF64748B);

  static const List<Color> trackPalette = [
    cyan,
    violet,
    emerald,
    pink,
  ];
}

class StudioTheme {
  /// Returns one shared instance. Building a fresh ThemeData on every
  /// rebuild made MaterialApp's AnimatedTheme see a "new" theme each time
  /// (its button styles hold closures, so the copies never compare equal)
  /// and start a theme cross-fade, which lerps the whole theme and rebuilds
  /// every widget that reads it on every frame. The HUD rebuilds ~30 times a
  /// second for the level meter, so the UI thread was kept busy constantly.
  static ThemeData darkTheme() => _dark;

  static final ThemeData _dark = _buildDarkTheme();

  static ThemeData _buildDarkTheme() {
    return ThemeData(
      brightness: Brightness.dark,
      useMaterial3: true,
      scaffoldBackgroundColor: StudioColors.bgCanvas,
      colorScheme: const ColorScheme.dark(
        primary: StudioColors.cyanPrimary,
        onPrimary: Color(0xFF020617),
        secondary: StudioColors.cyan,
        surface: StudioColors.bgRack,
        onSurface: StudioColors.textPrimary,
        outline: StudioColors.borderControl,
      ),
      dividerColor: StudioColors.borderSubtle,
      sliderTheme: SliderThemeData(
        activeTrackColor: StudioColors.cyan,
        inactiveTrackColor: StudioColors.borderSubtle,
        thumbColor: StudioColors.cyan,
        overlayColor: StudioColors.cyan.withValues(alpha: 0.16),
        trackHeight: 3,
        thumbShape: const RoundSliderThumbShape(enabledThumbRadius: 6),
      ),
      checkboxTheme: CheckboxThemeData(
        fillColor: WidgetStateProperty.resolveWith((states) {
          if (states.contains(WidgetState.selected)) {
            return StudioColors.cyanPrimary;
          }
          return Colors.transparent;
        }),
        checkColor: WidgetStateProperty.all(const Color(0xFF020617)),
        side: const BorderSide(color: StudioColors.borderControl, width: 1.5),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          backgroundColor: StudioColors.cyanPrimary,
          foregroundColor: const Color(0xFF020617),
          disabledBackgroundColor: StudioColors.borderSubtle,
          disabledForegroundColor: StudioColors.textMuted,
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
          textStyle: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
        ),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          foregroundColor: StudioColors.textPrimary,
          side: const BorderSide(color: StudioColors.borderControl),
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
          textStyle: const TextStyle(fontSize: 12, fontWeight: FontWeight.w500),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
        ),
      ),
    );
  }
}

/// Winamp-style frameless window drag titlebar in obsidian & cyan styling.
class WinampDeckHeader extends StatelessWidget {
  final String title;
  final String? subtitle;
  final List<Widget> actions;
  final bool draggable;

  const WinampDeckHeader({
    super.key,
    required this.title,
    this.subtitle,
    this.actions = const [],
    this.draggable = true,
  });

  @override
  Widget build(BuildContext context) {
    final bar = Container(
      height: 30,
      padding: const EdgeInsets.symmetric(horizontal: 10),
      decoration: const BoxDecoration(
        color: StudioColors.bgChrome,
        border: Border(
          bottom: BorderSide(color: StudioColors.borderSubtle, width: 1),
        ),
      ),
      child: Row(
        children: [
          Container(
            width: 3,
            height: 12,
            decoration: BoxDecoration(
              color: StudioColors.cyan,
              borderRadius: BorderRadius.circular(1),
            ),
          ),
          const SizedBox(width: 8),
          Text(
            title.toUpperCase(),
            style: const TextStyle(
              fontSize: 11,
              fontFamily: 'monospace',
              fontWeight: FontWeight.w700,
              letterSpacing: 0.9,
              color: StudioColors.textPrimary,
            ),
          ),
          if (subtitle != null && subtitle!.isNotEmpty) ...[
            const SizedBox(width: 8),
            Expanded(
              child: Text(
                subtitle!,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                  fontSize: 10,
                  fontFamily: 'monospace',
                  color: StudioColors.textMuted,
                ),
              ),
            ),
          ] else
            const Spacer(),
          ...actions,
        ],
      ),
    );

    if (!draggable) return bar;
    // Not window_manager's DragToMoveArea: its double-tap-to-maximize made
    // every button in the bar wait out the double-tap timeout before firing.
    return GestureDetector(
      behavior: HitTestBehavior.translucent,
      onPanStart: (_) => windowManager.startDragging(),
      child: bar,
    );
  }
}

/// Compact Winamp dock toggle badge button (`[PL]`, `[DSP]`, `[EQ]`) matching Web styling.
class WinampDockToggle extends StatelessWidget {
  final String label;
  final bool active;
  final String tooltip;
  final VoidCallback onPressed;

  const WinampDockToggle({
    super.key,
    required this.label,
    required this.active,
    required this.tooltip,
    required this.onPressed,
  });

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: tooltip,
      child: InkWell(
        onTap: onPressed,
        borderRadius: BorderRadius.circular(4),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
          decoration: BoxDecoration(
            color: active
                ? StudioColors.cyan.withValues(alpha: 0.16)
                : StudioColors.bgCanvas,
            borderRadius: BorderRadius.circular(4),
            border: Border.all(
              color: active
                  ? StudioColors.cyan.withValues(alpha: 0.55)
                  : StudioColors.borderControl,
            ),
          ),
          child: Text(
            label,
            style: TextStyle(
              fontSize: 10,
              fontFamily: 'monospace',
              fontWeight: FontWeight.w700,
              color: active ? StudioColors.cyan : StudioColors.textSecondary,
            ),
          ),
        ),
      ),
    );
  }
}
