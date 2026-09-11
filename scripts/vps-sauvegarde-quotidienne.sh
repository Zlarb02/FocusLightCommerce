#!/bin/sh
# ============================================================
#  SAUVEGARDE ALTO — obligation RGPD art. 32.1.c : « la capacite a
#  retablir la disponibilite des donnees et l'acces a celles-ci dans
#  des delais appropries en cas d'incident physique ou technique ».
#
#  Ecrit le 2026-09-11. Ce qui est sauvegarde et ce qui ne l'est pas :
#    · la BASE (commandes, clients)        -> ici, tous les jours
#    · le CONTENU editorial (JSON)         -> ici, tous les jours
#    · les IMAGES (1,1 Go, volume uploads) -> PAS ici : elles sont
#      recopiees HORS du serveur depuis le Mac. Les garder en double
#      sur le meme disque ne protege de rien qu'un `docker volume rm`
#      ne detruirait pas aussi.
#
#  RETENTION : 30 jours glissants. Ce n'est PAS l'archivage comptable
#  (10 ans) — celui-la vit dans la base elle-meme. Une sauvegarde doit
#  etre COURTE, sinon elle contredit le droit a l'effacement. Si une
#  restauration ramene des donnees qu'une personne avait demande
#  d'effacer, l'effacement doit etre rejoue.
# ============================================================
set -eu

DEST=/srv/backups
JOUR=$(date +%F)
LOG=$DEST/journal.log
mkdir -p "$DEST"

dire() { echo "$(date +'%F %T') $*" >> "$LOG"; }

# ---- LA BASE ------------------------------------------------
#  Ecriture en .tmp puis renommage : un fichier de sauvegarde a moitie
#  ecrit qui porte le bon nom est pire que pas de sauvegarde du tout.
#  LES IDENTIFIANTS SE LISENT DANS LE CONTENEUR, ils ne se codent pas
#  en dur : repris de scripts/backup-prod-db.sh, qui avait raison. Un
#  utilisateur change, et une sauvegarde codee en dur echoue en silence.
#  --no-owner : le dump se restaure dans n'importe quelle base, meme
#  sous un autre proprietaire. C'est ce qui fait la difference entre une
#  archive et une archive RESTAURABLE.
PGU=$(docker exec alto-db printenv POSTGRES_USER)
PGD=$(docker exec alto-db printenv POSTGRES_DB)

TMP="$DEST/alto-db-$JOUR.sql.gz.tmp"
if docker exec alto-db pg_dump --no-owner -U "$PGU" -d "$PGD" 2>>"$LOG" | gzip > "$TMP"; then
  TAILLE=$(stat -c %s "$TMP")
  #  UN DUMP MINUSCULE EST UN DUMP RATE. Sans ce garde-fou, le jour ou
  #  la base est vide ou inaccessible, on ecrase trente jours de
  #  sauvegardes valides par trente fichiers creux, sans un bruit.
  if [ "$TAILLE" -lt 1024 ]; then
    dire "X base : dump suspect ($TAILLE octets) - garde sous .suspect, rien ecrase"
    mv "$TMP" "$DEST/alto-db-$JOUR.sql.gz.suspect"
  else
    mv "$TMP" "$DEST/alto-db-$JOUR.sql.gz"
    dire "ok base : $TAILLE octets"
  fi
else
  rm -f "$TMP"; dire "X base : pg_dump a echoue"
fi

# ---- LE CONTENU EDITORIAL -----------------------------------
CT="$DEST/alto-contenu-$JOUR.tar.gz"
if tar czf "$CT.tmp" -C /var/lib/docker/volumes/alto-focus_content-data/_data . 2>>"$LOG"; then
  mv "$CT.tmp" "$CT"
  dire "ok contenu : $(stat -c %s "$CT") octets"
else
  rm -f "$CT.tmp"; dire "X contenu : tar a echoue"
fi

# ---- ROTATION -----------------------------------------------
find "$DEST" -maxdepth 1 -name 'alto-*' -mtime +30 -delete
dire "rotation : $(find "$DEST" -maxdepth 1 -name 'alto-db-*.sql.gz' | wc -l) sauvegarde(s) de base conservee(s)"
