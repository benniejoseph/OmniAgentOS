import 'package:asael/app/theme/macos_app_theme.dart';
import 'package:asael/features/results/macos_result_detail_view.dart';
import 'package:asael/features/results/results.dart' hide Json;
import 'package:flutter/material.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() => FlutterSecureStorage.setMockInitialValues({}));

  testWidgets('result workspace copies output and cancels through repository', (
    tester,
  ) async {
    final repository = _ResultRepository();
    await _pumpMac(
      tester,
      MacosResultDetailView(keyValue: 'agent:run-1', repository: repository),
    );

    expect(find.text('Research XAUUSD'), findsWidgets);
    expect(find.textContaining('Evidence-backed market brief'), findsOneWidget);
    expect(find.text('https://example.test/source'), findsOneWidget);

    await tester.tap(find.byKey(const Key('macos-result-cancel')));
    await tester.pumpAndSettle();
    expect(find.text('Cancel this agent run?'), findsOneWidget);
    await tester.tap(find.byKey(const Key('macos-result-cancel-confirm')));
    await tester.pumpAndSettle();
    expect(repository.canceledRun, 'run-1');
    expect(tester.takeException(), isNull);
  }, variant: TargetPlatformVariant.only(TargetPlatform.macOS));
}

Future<void> _pumpMac(WidgetTester tester, Widget home) async {
  tester.view.physicalSize = const Size(1500, 920);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(
    MaterialApp(theme: MacosAppTheme.light(), home: home),
  );
  await tester.pumpAndSettle();
}

class _ResultRepository implements ResultsRepository {
  ResultItem item = ResultItem.agent({
    'id': 'run-1',
    'prompt': 'Research XAUUSD',
    'status': 'running',
    'response': 'Evidence-backed market brief is still being assembled.',
    'startedAt': '2026-09-17T04:00:00.000Z',
    'grounding': {
      'status': 'verified',
      'citations': [
        {'url': 'https://example.test/source'},
      ],
    },
  });
  String? canceledRun;

  @override
  Future<ResultItem?> detail(String key) async => item;

  @override
  Future<void> cancel(String runId) async {
    canceledRun = runId;
    item = ResultItem.agent({
      'id': runId,
      'prompt': 'Research XAUUSD',
      'status': 'canceled',
      'response': 'The run was canceled.',
    });
  }

  @override
  Future<ResultsSnapshot> list() async => ResultsSnapshot(
    items: [item],
    evaluations: const [],
    sourceErrors: const [],
  );
}
