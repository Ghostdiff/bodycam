# Renders docs/demo.gif (run by .github/workflows/demo.yml).
Output demo.gif
Set Shell bash
Set FontSize 18
Set Width 1200
Set Height 760
Set Padding 24
Set Theme "Catppuccin Mocha"
Set TypingSpeed 45ms

Hide
Type "source demo/setup.sh && export PS1='$ '" Enter
Type "clear" Enter
Show

Type "bodycam run --ask=block -- python3 agent.py" Sleep 400ms Enter
Sleep 9s
Type "bodycam report" Sleep 400ms Enter
Sleep 7s
Type "clear && bodycam undo --yes" Sleep 400ms Enter
Sleep 4s
Type "ls src ../shared-data" Sleep 400ms Enter
Sleep 4s
