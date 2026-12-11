import 'package:asael/app/theme/macos_app_theme.dart';
import 'package:asael/features/meetings/meetings_view.dart';
import 'package:asael/features/meetings/meetings.dart' hide Json;
import 'package:asael/features/results/macos_result_detail_view.dart';
import 'package:asael/features/results/results.dart' hide Json;
import 'package:flutter/material.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() => FlutterSecureStorage.setMockInitialValues({}));

  testWidgets(
    'meeting workspace keeps decisions, consent, and evidence visible',
    (tester) async {
      await _pumpMac(
        tester,
        MeetingDetailView(
          desktop: true,
          id: 'meeting-1',
          repository: _MeetingRepository(),
        ),
      );

      expect(find.text('Mac release review'), findsWidgets);
      expect(
        find.text('Ship the signed candidate after targeted validation.'),
        findsOneWidget,
      );
      expect(find.text('Bennie'), findsOneWidget);
      expect(find.text('Release checklist'), findsOneWidget);
      expect(find.text('Participants & consent'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
  );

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

class _MeetingRepository implements MeetingsRepository {
  final meeting = Meeting(
    id: 'meeting-1',
    title: 'Mac release review',
    summary: 'Review the signed application candidate and deployment evidence.',
    status: 'scheduled',
    startAt: DateTime.utc(2026, 9, 17, 10),
    endAt: DateTime.utc(2026, 9, 17, 11),
    timezone: 'Asia/Kolkata',
    location: 'Asael Studio',
    accessClass: 'owner_private',
    revision: 4,
    participants: const [
      MeetingParticipant(
        id: 'person-1',
        name: 'Bennie',
        role: 'owner',
        response: 'accepted',
        attendeeConsent: 'granted',
        recordingConsent: 'granted',
      ),
    ],
    decisions: const [
      MeetingNote(
        id: 'decision-1',
        label: 'Ship the signed candidate after targeted validation.',
      ),
    ],
    commitments: const [],
    followUps: const [],
    evidence: const [
      MeetingEvidence(
        id: 'evidence-1',
        label: 'Release checklist',
        kind: 'source_revision',
        role: 'reference',
      ),
    ],
  );

  @override
  Future<Meeting> detail(String id) async => meeting;

  @override
  Future<List<Meeting>> list() async => [meeting];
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
