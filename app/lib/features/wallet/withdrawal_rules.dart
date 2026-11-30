import '../../core/utils/format.dart';
import '../../core/utils/json.dart';

/// Rates are quoted per lakh (100,000) diamonds, paid in BDT (৳).
const lakh = 100000;

/// `GET /withdrawals/quote`: who may withdraw, at which rate, in which steps. The server
/// enforces all of it again on the request.
class WithdrawalQuote {
  const WithdrawalQuote({
    required this.stepDiamonds,
    required this.minDiamonds,
    required this.maxDiamonds,
    this.refusalCode,
    this.refusalMessage,
    this.hostType,
    this.bdtPerLakh,
  });

  /// `withdrawal_agency_only`, `withdrawal_host_type_missing` or `withdrawals_disabled`.
  final String? refusalCode;
  final String? refusalMessage;

  /// `video` or `audio`.
  final String? hostType;
  final double? bdtPerLakh;
  final int stepDiamonds;
  final int minDiamonds;

  /// The largest whole-step amount the balance covers; 0 below the minimum.
  final int maxDiamonds;

  bool get canWithdraw => refusalCode == null && bdtPerLakh != null;

  factory WithdrawalQuote.fromJson(Json j) {
    final refusal = j.objOrNull('refusal');
    final rate = j['bdtPerLakh'];
    return WithdrawalQuote(
      refusalCode: refusal?.strOrNull('code'),
      refusalMessage: refusal?.strOrNull('message'),
      hostType: j.strOrNull('hostType'),
      bdtPerLakh: rate is num ? rate.toDouble() : null,
      stepDiamonds: j.integer('stepDiamonds', lakh),
      minDiamonds: j.integer('minDiamonds', lakh),
      maxDiamonds: j.integer('maxDiamonds'),
    );
  }
}

/// BDT paid for [diamonds] at [bdtPerLakh], rounded down to the paisa (as the server does).
double bdtPayout(int diamonds, double bdtPerLakh) =>
    ((diamonds * (bdtPerLakh * 100).round()) ~/ lakh) / 100;

/// Why [diamonds] can't be requested under [quote] with [available] diamonds, or null.
String? withdrawalAmountProblem(
  int diamonds,
  WithdrawalQuote quote,
  int available,
) {
  if (diamonds <= 0) return 'Choose how much to withdraw';
  if (diamonds % quote.stepDiamonds != 0) {
    return 'Withdrawals must be whole ${stepLabel(quote.stepDiamonds)} amounts';
  }
  if (diamonds < quote.minDiamonds) {
    return 'The minimum is ${amountLabel(quote.minDiamonds)} diamonds';
  }
  if (diamonds > available) {
    return 'You have ${Fmt.diamonds(available)} diamonds available';
  }
  return null;
}

/// "1 lakh" for the default step, else the diamond count.
String stepLabel(int step) =>
    step % lakh == 0 ? '${step ~/ lakh} lakh' : '${Fmt.diamonds(step)}-diamond';

/// "2 lakh (200000)" for whole lakhs, else the diamond count.
String amountLabel(int diamonds) => diamonds % lakh == 0
    ? '${diamonds ~/ lakh} lakh (${Fmt.diamonds(diamonds)})'
    : Fmt.diamonds(diamonds);
