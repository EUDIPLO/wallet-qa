# Runs on the phone through `adb shell`: a virtual HID touchscreen that taps where stdin says.
#   tap <x> <y>     screen pixels; answers "tapped <x> <y>"
#   wait <seconds>
# The device exists while this script holds /dev/uhid open; it is removed when stdin closes.
D=/data/local/tmp/vtouch
W=$(wm size | sed -n 's/.*Physical size: \([0-9]*\)x.*/\1/p')
H=$(wm size | sed -n 's/.*Physical size: [0-9]*x\([0-9]*\).*/\1/p')
hex() { printf '\\x%02x' "$1"; }
send() { # $1 = tip (0/1), $2 = x, $3 = y in 0..32767
  # UHID_INPUT2, size 8: report 1, tip, contact 0, X, Y, contact count 1
  printf "\\x0c\\x00\\x00\\x00\\x08\\x00\\x01$(hex $1)\\x00$(hex $(( $2 & 255 )))$(hex $(( $2 >> 8 )))$(hex $(( $3 & 255 )))$(hex $(( $3 >> 8 )))\\x01" > $D/ev.bin
  cat $D/ev.bin >&3
}
exec 3<>/dev/uhid || { echo "cannot open /dev/uhid"; exit 1; }
cat $D/create.bin >&3 || exit 1
sleep 1 # let Android add the input device
echo "ready ${W}x${H}"
while read -r op x y; do
  case "$op" in
    tap)
      sx=$(( x * 32767 / (W - 1) )); sy=$(( y * 32767 / (H - 1) ))
      send 1 $sx $sy; sleep 0.06; send 0 $sx $sy
      echo "tapped $x $y" ;;
    wait) sleep "$x" ;;
    quit) break ;;
  esac
done
