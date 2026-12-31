shipping() {
  if [ "$2" = true ] || [ "$1" -ge 5000 ]; then
    printf '%s\n' 0
  else
    printf '%s\n' 795
  fi
}
