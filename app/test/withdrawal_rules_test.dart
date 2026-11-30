import 'package:bigboss_live/core/utils/format.dart';
import 'package:bigboss_live/features/wallet/withdrawal_rules.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  final quote = WithdrawalQuote.fromJson({
    'refusal': null,
    'hostType': 'video',
    'bdtPerLakh': 900,
    'stepDiamonds': 100000,
    'minDiamonds': 100000,
    'maxDiamonds': 300000,
  });

  test('reads the quote', () {
    expect(quote.canWithdraw, isTrue);
    expect(quote.bdtPerLakh, 900);
    final refused = WithdrawalQuote.fromJson({
      'refusal': {
        'code': 'withdrawal_agency_only',
        'message': 'Only agency hosts can withdraw',
      },
      'hostType': null,
      'bdtPerLakh': null,
      'stepDiamonds': 100000,
      'minDiamonds': 100000,
      'maxDiamonds': 0,
    });
    expect(refused.canWithdraw, isFalse);
    expect(refused.refusalCode, 'withdrawal_agency_only');
  });

  test('pays per lakh, rounded down to the paisa like the server', () {
    expect(bdtPayout(100000, 900), 900);
    expect(bdtPayout(200000, 800), 1600);
    expect(bdtPayout(100000, 899.99), 899.99);
  });

  test('allows whole lakhs only, within the minimum and the balance', () {
    expect(withdrawalAmountProblem(200000, quote, 350000), isNull);
    expect(
      withdrawalAmountProblem(150000, quote, 350000),
      contains('whole 1 lakh'),
    );
    expect(withdrawalAmountProblem(0, quote, 350000), isNotNull);
    expect(
      withdrawalAmountProblem(400000, quote, 350000),
      contains('available'),
    );
  });

  test('taka uses lakh grouping', () {
    expect(Fmt.bdt(100000), '৳1,00,000');
    expect(Fmt.bdt(900), '৳900');
    expect(Fmt.bdt(1234.5), '৳1,234.50');
  });

  test('labels lakhs', () {
    expect(amountLabel(200000), '2 lakh (200000)');
    expect(stepLabel(100000), '1 lakh');
  });
}
