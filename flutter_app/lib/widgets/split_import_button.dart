import 'package:flutter/material.dart';

enum ImportFileFormat {
  json,
  wav,
}

extension ImportFileFormatLabel on ImportFileFormat {
  String get shortLabel => this == ImportFileFormat.json ? 'JSON' : 'WAV';
  String get subtitle =>
      this == ImportFileFormat.json ? '.sound.json' : '.wav audio';
}

/// Reusable split-button component for importing JSON (default) or WAV files.
class SplitImportButton extends StatefulWidget {
  final ImportFileFormat initialFormat;
  final bool enabled;
  final ValueChanged<ImportFileFormat> onImport;
  final ValueChanged<ImportFileFormat>? onFormatChanged;

  const SplitImportButton({
    super.key,
    this.initialFormat = ImportFileFormat.json,
    this.enabled = true,
    required this.onImport,
    this.onFormatChanged,
  });

  @override
  State<SplitImportButton> createState() => _SplitImportButtonState();
}

class _SplitImportButtonState extends State<SplitImportButton> {
  late ImportFileFormat _selected = widget.initialFormat;

  void _selectAndImport(ImportFileFormat format) {
    setState(() => _selected = format);
    widget.onFormatChanged?.call(format);
    widget.onImport(format);
  }

  @override
  Widget build(BuildContext context) {
    return Container(
      decoration: BoxDecoration(
        color: const Color(0xFF080B11),
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: const Color(0xFF334155)),
      ),
      child: IntrinsicHeight(
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            InkWell(
              borderRadius: const BorderRadius.horizontal(
                left: Radius.circular(7),
              ),
              onTap: widget.enabled ? () => widget.onImport(_selected) : null,
              child: Padding(
                padding:
                    const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    const Icon(
                      Icons.upload_file,
                      size: 15,
                      color: Color(0xFF22D3EE),
                    ),
                    const SizedBox(width: 6),
                    Text.rich(
                      TextSpan(
                        children: [
                          const TextSpan(
                            text: 'Import ',
                            style: TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w600,
                              color: Color(0xFFF1F5F9),
                            ),
                          ),
                          TextSpan(
                            text: '(${_selected.shortLabel})',
                            style: const TextStyle(
                              fontSize: 11,
                              fontWeight: FontWeight.w500,
                              color: Color(0xFF94A3B8),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
            const VerticalDivider(
              width: 1,
              thickness: 1,
              color: Color(0xFF334155),
            ),
            PopupMenuButton<ImportFileFormat>(
              enabled: widget.enabled,
              tooltip: 'Select import file format',
              color: const Color(0xFF0F1521),
              initialValue: _selected,
              onSelected: _selectAndImport,
              itemBuilder: (context) => [
                for (final fmt in ImportFileFormat.values)
                  PopupMenuItem<ImportFileFormat>(
                    value: fmt,
                    child: Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Text(
                              fmt.shortLabel,
                              style: const TextStyle(
                                fontSize: 12,
                                fontWeight: FontWeight.w600,
                                color: Color(0xFFF1F5F9),
                              ),
                            ),
                            Text(
                              fmt.subtitle,
                              style: const TextStyle(
                                fontSize: 11,
                                fontFamily: 'monospace',
                                color: Color(0xFF94A3B8),
                              ),
                            ),
                          ],
                        ),
                        if (_selected == fmt)
                          const Icon(
                            Icons.check,
                            size: 16,
                            color: Color(0xFF22D3EE),
                          ),
                      ],
                    ),
                  ),
              ],
              child: const Padding(
                padding: EdgeInsets.symmetric(horizontal: 6, vertical: 7),
                child: Icon(
                  Icons.arrow_drop_down,
                  size: 18,
                  color: Color(0xFF94A3B8),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
