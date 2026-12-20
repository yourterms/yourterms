# Scratch: applies one reviewer-style mutation to installer.nsi before the test builds.
import sys
p = "apps/desktop/installer.nsi"
s = open(p, encoding="utf-8").read()
name = sys.argv[1]
mutations = {
    "no-recovery": ('  ${If} ${FileExists} "$INSTDIR.old\\*.*"\n    ${If} ${FileExists} "$INSTDIR.old\\${UNINSTALLER}"\n    ${AndIfNot}', '  ${If} 0 = 1\n    ${If} ${FileExists} "$INSTDIR.old\\${UNINSTALLER}"\n    ${AndIfNot}'),
    "payload-first": ('  ${If} ${FileExists} "$R7\\${UNINSTALLER}"\n    ${IfNot} ${FileExists} "$R8\\${UNINSTALLER}"', '  RMDir /r "$R7"\n  ${If} ${FileExists} "$R7\\${UNINSTALLER}"\n    ${IfNot} ${FileExists} "$R8\\${UNINSTALLER}"'),
    "username-mutex": ('  ${WordReplace} "$INSTDIR" "\\" "/" "+" $R1\n', '  ReadEnvStr $R1 USERNAME\n'),
    "started-anyway": ('        ${Record} "not installed; Windows did not start the version that was there either, exit code 2"', '        ${Record} "not installed; started the version that was there, exit code 2"'),
}
a, b = mutations[name]
assert a in s, name
open(p, "w", encoding="utf-8").write(s.replace(a, b, 1))
print("mutated:", name)
