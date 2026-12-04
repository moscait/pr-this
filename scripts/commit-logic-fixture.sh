#!/bin/sh
# Builds the shared test repository for LogicDistillery's commit-logic contract (docs/design/logic-history.md,
# "Testing"): the same commits, with the same ids, every time. PR This's tests summarize it, and LogicDistillery's CLI
# can summarize the same repository to check that both give identical summaries.
#
# Usage: scripts/commit-logic-fixture.sh <empty or missing directory>
# Each commit's subject says what it exercises.
set -eu

dir=${1:?usage: commit-logic-fixture.sh <directory>}
mkdir -p "$dir"
cd "$dir"
if [ -n "$(ls -A .)" ]; then echo "commit-logic-fixture: $dir is not empty" >&2; exit 1; fi

export GIT_AUTHOR_NAME=Fixture GIT_AUTHOR_EMAIL=fixture@example.com GIT_COMMITTER_NAME=Fixture GIT_COMMITTER_EMAIL=fixture@example.com
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null TZ=UTC
n=0
commit() {
  n=$((n + 1))
  GIT_AUTHOR_DATE="2026-01-01T00:$(printf %02d "$n"):00Z" GIT_COMMITTER_DATE="2026-01-01T00:$(printf %02d "$n"):00Z" \
    git -c commit.gpgsign=false commit -q --allow-empty -m "$1"
}
git init -q -b main

mkdir -p src
cat > src/Fees.java <<'J'
class Fees {
  static int GRACE_DAYS = 5;

  int lateFee(int days) {
    return days > GRACE_DAYS ? 10 : 0;
  }

  int fee(int amount) {
    return amount * 2;
  }
}
J
cat > src/billing.py <<'P'
def total(a, b):
    return a + b


def round_money(x):
    return round(x, 2)


def tax(x):
    return x * 0.2
P
printf 'hello\n' > README.md
git add -A && commit "root: rules added"

sed 's/return days > GRACE_DAYS ? 10 : 0;/return days > GRACE_DAYS ? 15 : 0;/' src/Fees.java > t && mv t src/Fees.java
git add -A && commit "modified rule: Fees.lateFee"

sed 's/    return a + b/    return  a + b   # sum/' src/billing.py > t && mv t src/billing.py
git add -A && commit "reformat only: total (cosmetic)"

cat > src/billing.py <<'P'
def total(a, b):
    return  a + b   # sum


def tax(x):
    return x * 0.2
P
printf 'def round_money(x):\n    return round(x, 2)\n' > src/money.py
git add -A && commit "move unchanged: round_money billing.py -> money.py"

cat > src/billing.py <<'P'
def total(a, b):
    return  a + b   # sum
P
printf 'def round_money(x):\n    return round(x, 2)\n\n\ndef tax(x):\n    return x * 0.25\n' > src/money.py
git add -A && commit "move modified: tax billing.py -> money.py"

cat > src/Fees.java <<'J'
class Fees {
  static int GRACE_DAYS = 5;

  int lateFee(int days, boolean vip) {
    return vip ? 0 : lateFee(days);
  }

  int lateFee(int days) {
    return days > GRACE_DAYS ? 15 : 0;
  }

  int fee(int amount) {
    return amount * 2;
  }
}
J
git add -A && commit "overload inserted above: Fees.lateFee(int, boolean)"

sed 's/static int GRACE_DAYS = 5;/static int GRACE_DAYS = 7;/' src/Fees.java > t && mv t src/Fees.java
git add -A && commit "field initializer changed: Fees.GRACE_DAYS"

sed -e 's/int fee(int amount)/long fee(long amount)/' src/Fees.java > t && mv t src/Fees.java
git add -A && commit "parameter type changed: Fees.fee(int) -> fee(long)"

printf 'hello, world\n' > README.md
sed 's/x \* 0.25/x * 0.3/' src/money.py > t && mv t src/money.py
git add -A && commit "undescribed file: README.md (complete: false)"

git mv src/money.py src/currency.py
commit "rename: money.py -> currency.py"

git checkout -q -b side
sed 's/round(x, 2)/round(x, 3)/' src/currency.py > t && mv t src/currency.py
git add -A && commit "on a branch: round_money modified"
git checkout -q main
printf 'def total(a, b):\n    return  a + b   # sum\n\n\ndef count(xs):\n    return len(xs)\n' > src/billing.py
git add -A && commit "main: count added"
GIT_AUTHOR_DATE="2026-01-01T00:59:00Z" GIT_COMMITTER_DATE="2026-01-01T00:59:00Z" \
  git -c commit.gpgsign=false merge -q --no-ff -m "merge: side (first parent sees round_money modified)" side
