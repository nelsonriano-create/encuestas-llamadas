-- 26-dic-2026: las 6 cuentas de llamadas (enc1..enc6) se prestan a quien está trabajando.
-- Ya no se reserva una por usuario: se pueden crear todos los encuestadores que se quiera.
-- Ver enc_tomar_sip / enc_soltar_sip (migración encuestas_lineas_compartidas, préstamo de 5 minutos).

-- 26-dic: enc_asignar_municipio (migración encuestas_un_contacto_un_encuestador) no deja asignar un municipio
-- con asignación activa de otra persona (salvo «Sin reporte») y nunca entrega un contacto que ya le contestó a otra persona.
