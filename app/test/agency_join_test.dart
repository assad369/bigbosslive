import 'package:bigboss_live/features/agency/agency_widgets.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  Future<String?> ask(WidgetTester tester, List<String> taps) async {
    String? answer = 'unset';
    await tester.pumpWidget(
      MaterialApp(
        home: Builder(
          builder: (context) => TextButton(
            onPressed: () async => answer = await confirmAgencyJoin(
              context,
              agencyName: 'Crown',
              action: 'Join',
            ),
            child: const Text('open'),
          ),
        ),
      ),
    );
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    expect(find.text('Join Crown?'), findsOneWidget);
    // The terms say both rules before the user commits.
    expect(find.textContaining('locked to this agency'), findsOneWidget);
    expect(find.textContaining('can’t send them'), findsOneWidget);
    expect(find.textContaining('withdrawal rate'), findsOneWidget);
    for (final t in taps) {
      await tester.tap(find.text(t));
      await tester.pumpAndSettle();
    }
    return answer;
  }

  testWidgets('joining asks first, with the terms and the host type', (
    tester,
  ) async {
    expect(await ask(tester, ['Video host', 'Join']), 'video');
    expect(await ask(tester, ['Audio host', 'Join']), 'audio');
    expect(await ask(tester, ['Cancel']), isNull);
  });

  testWidgets('Join stays disabled until a host type is picked', (
    tester,
  ) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Builder(
          builder: (context) => TextButton(
            onPressed: () =>
                confirmAgencyJoin(context, agencyName: 'Crown', action: 'Join'),
            child: const Text('open'),
          ),
        ),
      ),
    );
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    final join = tester.widget<FilledButton>(
      find.widgetWithText(FilledButton, 'Join'),
    );
    expect(join.onPressed, isNull);
  });
}
