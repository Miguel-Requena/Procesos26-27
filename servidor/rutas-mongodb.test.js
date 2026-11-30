const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

function ejecutar(codigo) {
    const uri = new URL(process.env.MONGODB_TEST_URL);
    assert.ok(["localhost","127.0.0.1"].includes(uri.hostname));
    assert.ok(uri.pathname.startsWith("/pruebas_"));
    const r = spawnSync(process.execPath,["-e",`(async()=>{
        const assert=require('node:assert/strict'),logica=require('./logica'),datos=require('./datos');
        const {MongoClient}=require('mongodb');const manual=new MongoClient(process.env.DATABASE_URL);
        try {await manual.connect();const db=manual.db();${codigo}}
        finally {await manual.close();await datos.cerrar();}
    })().catch(e=>{console.error(e.stack);process.exitCode=1;});`],{
        cwd:__dirname,timeout:40000,encoding:"utf8",env:{...process.env,DATABASE_URL:process.env.MONGODB_TEST_URL,NODE_ENV:"test"}
    });
    assert.equal(r.status,0,r.stderr);return r.stdout.trim();
}

test("P22 MongoDB: transacciones, conflictos simultáneos, rollback e itinerario persistente", {
    skip: !process.env.MONGODB_TEST_URL, timeout: 90000
}, () => {
    const rutaId = ejecutar(`
        const prefijo='p22-'+require('node:crypto').randomUUID();
        async function cuenta(nombre,rol) {
            const u=await logica.registrarUsuario(nombre+'-'+prefijo+'@example.com','clave-prueba');
            await db.collection('usuarios').updateOne({id:u.id},{$set:{confirmado:true,rol}});return datos.buscarPorId(u.id);
        }
        const admin=await cuenta('admin','administrador'),cliente=await cuenta('cliente','cliente'),c1=await cuenta('conductor1','conductor'),c2=await cuenta('conductor2','conductor');
        async function vehiculo(n) {return logica.gestionarRecursos('vehiculos',admin,{matricula:'P'+admin.id+'V'+n,tipoVehiculo:'Tráiler',capacidad:80,unidadCapacidad:'m³',sede:'Yecla',activo:true,disponible:true});}
        async function conductor(usuarioId) {return logica.gestionarRecursos('conductores',admin,{usuarioId,nombre:'Miguel',sede:'Yecla',activo:true,disponible:true});}
        const v1=await vehiculo(1),v2=await vehiculo(2),r1=await conductor(c1.id),r2=await conductor(c2.id),solicitudes=[];
        for(let i=0;i<4;i++) {
            const {solicitud:s}=await logica.crearSolicitud({fabricante:'Fábrica',origen:'Industria 1',fecha:'2099-12-01',destinatario:'Tienda '+i,destino:'Entrega '+i,localidadEntrega:'Rubí',codigoPostalEntrega:'08191',contactoEntrega:{nombre:'Ana',telefono:'612345678'},contactoRecogida:{nombre:'Eva',telefono:'623456789'},mobiliario:[{descripcion:'Sofá',cantidad:2,unidad:'bultos'}]},prefijo+'-s'+i,cliente);
            solicitudes.push(await logica.revisarSolicitud(s.id,{accion:'aceptar',revision:0},admin));
        }
        const resumenes=await logica.consultarSolicitudesAdministracion({estado:'aceptada'},admin);
        assert.equal(resumenes.find(s=>s.id===solicitudes[0].id).entregaCompleta,true);
        assert.equal(resumenes.find(s=>s.id===solicitudes[0].id).contactoEntrega,undefined);
        const entrada={fecha:'2099-12-15',sede:'Yecla',vehiculoId:v1.id,conductorRecursoId:r1.id,solicitudes:[solicitudes[1].id,solicitudes[0].id]};
        const intentos=await Promise.allSettled([
            logica.planificarRuta(entrada,admin),
            logica.planificarRuta({...entrada,fecha:'2099-12-16',vehiculoId:v2.id,conductorRecursoId:r2.id},admin)]);
        assert.equal(intentos.filter(r=>r.status==='fulfilled').length,1);
        assert.equal(intentos.find(r=>r.status==='rejected').reason.estado,409);
        const ruta=intentos.find(r=>r.status==='fulfilled').value;
        assert.deepEqual(ruta.paradas.map(p=>p.solicitudId),entrada.solicitudes);
        assert.equal(ruta.conductor.nombre,'Miguel');
        for(const id of entrada.solicitudes) {
            const s=await datos.detalleSolicitud(cliente.id,id);assert.equal(s.estado,'planificada');assert.equal(s.rutaId,ruta.id);assert.equal(s.historial.length,3);
        }
        const libreV=ruta.vehiculoId===v1.id?v2:v1,libreC=ruta.conductorRecursoId===r1.id?r2:r1;
        for(const cambios of [{vehiculoId:ruta.vehiculoId,conductorRecursoId:libreC.id},{vehiculoId:libreV.id,conductorRecursoId:ruta.conductorRecursoId}]) {
            await assert.rejects(logica.planificarRuta({...entrada,...cambios,fecha:ruta.fecha,solicitudes:[solicitudes[2].id]},admin),{estado:409});
            assert.equal((await datos.detalleSolicitud(cliente.id,solicitudes[2].id)).estado,'aceptada');
        }
        const recursoActual=(await datos.listarRecursos('vehiculos')).find(r=>r.id===libreV.id);
        await logica.gestionarRecursos('vehiculos',admin,{...recursoActual,disponible:false},libreV.id);
        await assert.rejects(logica.planificarRuta({...entrada,fecha:'2099-12-17',vehiculoId:libreV.id,conductorRecursoId:libreC.id,solicitudes:[solicitudes[3].id]},admin),{estado:409});
        assert.equal((await datos.detalleSolicitud(cliente.id,solicitudes[3].id)).estado,'aceptada');
        assert.equal(await db.collection('rutas').countDocuments({responsableId:admin.id}),1);
        console.log(ruta.id);
    `);
    ejecutar(`
        const ruta=await datos.detalleRuta(${JSON.stringify(rutaId)});
        assert.equal(ruta.conductor.nombre,'Miguel');assert.equal(ruta.paradas.length,2);assert.equal(ruta.paradas[0].destinatario,'Tienda 1');
        assert.equal(ruta.paradas[0].contacto.telefono,'612345678');
        for(const p of ruta.paradas) assert.equal((await datos.detalleSolicitud(undefined,p.solicitudId)).rutaId,ruta.id);
    `);
    ejecutar(`
        const ruta=await datos.detalleRuta(${JSON.stringify(rutaId)}),conductor=await datos.buscarPorId(ruta.conductorId);
        const admin=await datos.buscarPorId(ruta.responsableId);
        const inicio={accion:'iniciar',revision:0,clave:'mongo-p23-inicio-00001'};
        const segunda=ruta.paradas[1].solicitudId;
        await db.collection('solicitudes').updateOne({id:segunda},{$set:{estado:'aceptada'}});
        await assert.rejects(logica.consultarRutaConductor(ruta.id,conductor,inicio),{estado:409});
        assert.equal((await datos.detalleRuta(ruta.id)).estado,'planificada');
        assert.equal((await datos.detalleSolicitud(undefined,ruta.paradas[0].solicitudId)).estado,'planificada');
        await db.collection('solicitudes').updateOne({id:segunda},{$set:{estado:'planificada'}});
        const simultaneos=await Promise.all([logica.consultarRutaConductor(ruta.id,conductor,inicio),logica.consultarRutaConductor(ruta.id,conductor,inicio)]);
        assert.equal(simultaneos[0].revision,1);assert.equal(simultaneos[1].revision,1);
        const id=ruta.paradas[0].solicitudId;
        const resultados=await Promise.allSettled([
            logica.consultarRutaConductor(ruta.id,conductor,{accion:'entregar',revision:1,solicitudId:id,clave:'mongo-p23-entrega-0001'}),
            logica.consultarRutaConductor(ruta.id,conductor,{accion:'incidencia',revision:1,solicitudId:id,motivo:'Ausente ficticio',clave:'mongo-p23-incidencia-001'})]);
        assert.equal(resultados.filter(r=>r.status==='fulfilled').length,1);
        assert.equal(resultados.find(r=>r.status==='rejected').reason.estado,409);
        let actual=await logica.consultarRutaConductor(ruta.id,conductor);
        assert.equal(actual.activa,true); // Queda al menos otra parada.
        for(const p of actual.paradas) {
            if(p.estado==='completada') continue;
            actual=await logica.consultarRutaConductor(ruta.id,conductor,{accion:'entregar',revision:actual.revision,solicitudId:p.solicitudId,clave:'mongo-p23-fin-'+p.solicitudId});
        }
        assert.equal(actual.estado,'completada');assert.equal(actual.activa,false);
        for(const p of actual.paradas) {
            const s=await datos.detalleSolicitud(undefined,p.solicitudId);
            const cliente=await datos.buscarPorId(s.clienteId);
            assert.equal((await logica.consultarTransportes('solicitudes',cliente,s.id)).estado,'completada');
            assert.equal(s.historial.filter(h=>h.accion==='iniciar').length,1);
        }
        const aceptada=await db.collection('solicitudes').findOne({estado:'aceptada',clienteId:(await datos.detalleSolicitud(undefined,id)).clienteId});
        const reutilizada=await logica.planificarRuta({fecha:ruta.fecha,sede:'Yecla',vehiculoId:ruta.vehiculoId,conductorRecursoId:ruta.conductorRecursoId,solicitudes:[aceptada.id]},admin);
        assert.equal(reutilizada.estado,'planificada');
    `);
    ejecutar(`
        const ruta=await datos.detalleRuta(${JSON.stringify(rutaId)});
        assert.equal(ruta.estado,'completada'); assert.equal(ruta.activa,false);
        for(const p of ruta.paradas) assert.equal((await datos.detalleSolicitud(undefined,p.solicitudId)).estado,'completada');
    `);
});

test("P22 MongoDB: un conductor con ruta activa no cambia de perfil ni se da de baja, ni siquiera en paralelo", {
    skip: !process.env.MONGODB_TEST_URL, timeout: 90000
}, () => {
    ejecutar(`
        const prefijo='activa-'+require('node:crypto').randomUUID();
        async function cuenta(nombre,rol) {
            const u=await logica.registrarUsuario(nombre+'-'+prefijo+'@example.com','clave-prueba');
            await db.collection('usuarios').updateOne({id:u.id},{$set:{confirmado:true,rol}});return datos.buscarPorId(u.id);
        }
        const admin=await cuenta('admin','administrador'),cliente=await cuenta('cliente','cliente');
        const vehiculo=await logica.gestionarRecursos('vehiculos',admin,{matricula:'ACT'+admin.id+'V',tipoVehiculo:'Camión',capacidad:80,unidadCapacidad:'m³',sede:'Yecla',activo:true,disponible:true});
        let n=0;
        async function aceptada() {
            const {solicitud:s}=await logica.crearSolicitud({fabricante:'Fábrica',origen:'Industria 1',fecha:'2099-12-01',destinatario:'Tienda',destino:'Entrega '+n,localidadEntrega:'Rubí',codigoPostalEntrega:'08191',contactoEntrega:{nombre:'Ana',telefono:'612345678'},contactoRecogida:{nombre:'Eva',telefono:'623456789'},mobiliario:[{descripcion:'Sofá',cantidad:2,unidad:'bultos'}]},prefijo+'-s'+(n++),cliente);
            return logica.revisarSolicitud(s.id,{accion:'aceptar',revision:0},admin);
        }
        async function conductor(nombre) {
            const c=await cuenta(nombre,'conductor');
            return {c,recurso:await logica.gestionarRecursos('conductores',admin,{usuarioId:c.id,sede:'Yecla',activo:true,disponible:true})};
        }

        const {c,recurso}=await conductor('conductor'),solicitud=await aceptada();
        const ruta=await logica.planificarRuta({fecha:'2099-11-20',sede:'Yecla',vehiculoId:vehiculo.id,conductorRecursoId:recurso.id,solicitudes:[solicitud.id]},admin);
        await assert.rejects(logica.cambiarPerfilEquipo(c.id,'cliente',admin),e=>e.estado===409 && e.message.includes('ruta activa'));
        await assert.rejects(logica.eliminarUsuario(c.id,admin),{estado:409});
        await assert.rejects(logica.eliminarUsuario(c.id,c),{estado:409});
        const intacta=await datos.buscarPorId(c.id);assert.equal(intacta.rol,'conductor');assert.equal(intacta.activo,true);

        let actual=await logica.consultarRutaConductor(ruta.id,c,{accion:'iniciar',revision:0,clave:'mongo-activa-inicio-001'});
        await assert.rejects(logica.cambiarPerfilEquipo(c.id,'cliente',admin),{estado:409});
        actual=await logica.consultarRutaConductor(ruta.id,c,{accion:'entregar',revision:actual.revision,solicitudId:solicitud.id,clave:'mongo-activa-entrega-001'});
        assert.equal(actual.activa,false);
        assert.equal((await logica.cambiarPerfilEquipo(c.id,'cliente',admin)).rol,'cliente');
        assert.equal((await logica.cambiarPerfilEquipo(c.id,'conductor',admin)).rol,'conductor');
        assert.equal((await logica.eliminarUsuario(c.id,c)).activo,false);

        // Planificar y retirar el perfil a la vez: nunca queda una ruta activa de una cuenta que ya no es conductor.
        for (let i=0;i<5;i++) {
            const otro=await conductor('carrera'+i),s=await aceptada();
            await Promise.allSettled([
                logica.planificarRuta({fecha:'2099-11-2'+(i+1),sede:'Yecla',vehiculoId:vehiculo.id,conductorRecursoId:otro.recurso.id,solicitudes:[s.id]},admin),
                logica.cambiarPerfilEquipo(otro.c.id,'cliente',admin)]);
            const final=await datos.buscarPorId(otro.c.id),activas=await db.collection('rutas').countDocuments({conductorId:otro.c.id,activa:true});
            assert.ok(final.rol==='conductor' ? activas===1 : activas===0, 'rol '+final.rol+' con '+activas+' rutas activas');
            assert.equal((await datos.detalleSolicitud(undefined,s.id)).estado,activas ? 'planificada' : 'aceptada');
        }
    `);
});
