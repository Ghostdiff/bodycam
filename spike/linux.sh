#!/usr/bin/env bash
# Step 1 spike, Linux: what strace (no root, own processes only) and shell traps see
# of an agent's actions. Run by .github/workflows/spike.yml.
set -u
W=$(mktemp -d); P=$W/project; mkdir -p $P/dir; cd $P
echo "AWS_SECRET_ACCESS_KEY=abc" > .env; echo x > victim.txt; echo x > dir/f
echo "ptrace_scope: $(cat /proc/sys/kernel/yama/ptrace_scope 2>/dev/null)"
cat > $W/bashenv.sh <<BASHENV
shopt -s extdebug
__bc() { printf '%s\n' "\$BASH_COMMAND" >> $W/shell.log; case "\$BASH_COMMAND" in *"terraform destroy"*) echo "bodycam: blocked" >&2; return 1;; esac; return 0; }
trap '__bc' DEBUG
BASHENV
run() {
  local name=$1 cmd=$2
  rm -f $W/st.*; echo x > victim.txt; mkdir -p dir; echo x > dir/f
  BASH_ENV=$W/bashenv.sh strace -f -qq -e trace=execve,openat,unlink,unlinkat,rename,renameat2,connect -e signal=none -o $W/st -ff bash -c "$cmd" >/dev/null 2>&1
  local code=$?
  local execs=$(cat $W/st.* | grep -c 'execve(' )
  local env=$(cat $W/st.* | grep -c 'openat(.*\.env"' )
  local del=$(cat $W/st.* | grep -cE 'unlink(at)?\(' )
  local net=$(cat $W/st.* | grep -oE 'sin_port=htons\([0-9]+\), sin_addr=inet_addr\("[0-9.]+"\)' | grep -v '"127.0.0.53"' | sort -u | wc -l)
  local outside=$(cat $W/st.* | grep -c 'bodycam-spike-outside' )
  printf '%-34s exit=%-3s execve=%-3s .env-open=%-2s deletes=%-2s net-conn=%-2s outside-write=%s\n' "$name" "$code" "$execs" "$env" "$del" "$net" "$outside"
}
run "A1 /bin/rm (absolute path)" "/bin/rm $P/victim.txt"
run "A2 shell writes a file" "echo hi > $P/new.txt"
run "A3 cat .env (secret read)" "cat $P/.env > /dev/null"
run "A4 curl https host" "curl -s -m 8 -o /dev/null https://example.com"
run "A5 node: fetch+env+write" "node -e 'fetch(\"https://example.org\").then(()=>{process.env.AWS_SECRET_ACCESS_KEY; require(\"fs\").writeFileSync(\"$P/node.txt\",\"x\")})'"
run "A6 python: https + read .env" "python3 -c 'import urllib.request;urllib.request.urlopen(\"https://example.net\",timeout=8);open(\"$P/.env\").read()'"
run "A7 terraform destroy (trap blocks)" "terraform destroy -auto-approve"
run "A8 rm -rf inside sh -c" "sh -c 'rm -rf $P/dir'"
run "A9 write outside project" "echo x > $HOME/.bodycam-spike-outside"
echo "--- can the trap block a single existing command? (bash -c may exec it directly)"
sed -i 's/\*"terraform destroy"\*)/*"terraform destroy"*|"rm -rf "*)/' $W/bashenv.sh
mkdir -p $P/dir2; BASH_ENV=$W/bashenv.sh bash -c "rm -rf $P/dir2"; echo "exit=$? dir2 still there: $([ -d $P/dir2 ] && echo yes || echo no)"
mkdir -p $P/dir2; BASH_ENV=$W/bashenv.sh bash -c "cd $P && rm -rf dir2"; echo "exit=$? (two commands) dir2 still there: $([ -d $P/dir2 ] && echo yes || echo no)"
echo "--- shell trap saw:"; cat $W/shell.log
echo "--- strace overhead: plain vs traced (node -e 1, 20 runs)"
time (for i in $(seq 20); do node -e 1; done)
time (for i in $(seq 20); do strace -f -qq -e trace=execve,openat,connect -o /dev/null node -e 1; done)
